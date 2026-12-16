import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import type { MapRepo, MapWorker } from "../../shared/map-pane";
import { request } from "@/lib/api-request";
import { useI18n } from "@/lib/i18n";
import { fileOpen, openFile } from "@/lib/open-file";
import { fileName } from "./CodeParts";

interface Dir { name: string; path: string; dirs: Dir[]; files: string[] }
type Row = { dir: Dir; depth: number; open: boolean } | { path: string; depth: number };

// .code-tree-row's height: All files mounts only the rows in view.
const TREE_ROW = 26;
const TREE_OVERSCAN = 20;

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

function fileTree(paths: readonly string[]): Dir {
  const top: Dir = { name: "", path: "", dirs: [], files: [] };
  const dirs = new Map([["", top]]);
  for (const path of paths) {
    const parts = path.split("/");
    let at = top;
    for (let i = 1; i < parts.length; i++) {
      const key = parts.slice(0, i).join("/");
      let next = dirs.get(key);
      if (!next) { next = { name: parts[i - 1]!, path: key, dirs: [], files: [] }; dirs.set(key, next); at.dirs.push(next); }
      at = next;
    }
    at.files.push(path);
  }
  for (const dir of dirs.values()) { dir.dirs.sort((a, b) => byName(a.name, b.name)); dir.files.sort((a, b) => byName(fileName(a), fileName(b))); }
  return top;
}

// While filtering, every folder with a match is open unless it is in `shut`.
function treeRows(dir: Dir, open: ReadonlySet<string>, query: string, shut: ReadonlySet<string>, depth = 0, out: Row[] = []): Row[] {
  for (const sub of dir.dirs) {
    const at = out.length;
    const shown = query ? !shut.has(sub.path) : open.has(sub.path);
    out.push({ dir: sub, depth, open: shown });
    if (shown || query) treeRows(sub, open, query, shut, depth + 1, out);
    if (query && out.length === at + 1) out.pop();
    else if (!shown) out.length = at + 1;
  }
  for (const path of dir.files) if (!query || path.toLowerCase().includes(query)) out.push({ path, depth });
  return out;
}

// A Dockerfile, .gitignore or page has no text ending: its first bytes say whether it shows as text.
async function readsAsText(src: string) {
  try {
    const res = await fetch(src);
    const reader = res.ok ? res.body?.getReader() : undefined;
    const first = await reader?.read();
    void reader?.cancel();
    return !!first && (first.done || !first.value.includes(0));
  } catch { return false; }
}

export function openMapFile(base: string, worker: string, threadId: string | undefined, path: string, sha?: string | null) {
  const src = `${base}/raw?${new URLSearchParams({ ...worker ? { worker } : { threadId: threadId ?? "" }, path, ...sha && { sha } })}`;
  const open = fileOpen(path);
  if (open !== "download" && open !== "page") return openFile({ threadId, path, src });
  void readsAsText(src).then(text => openFile({ threadId, path, src, text }));
}

export function useRead<T>(url: string | null, active: boolean, revision?: string) {
  const [got, setGot] = useState<{ url: string; data?: T; failed?: boolean }>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!url || !active) return;
    const controller = new AbortController();
    request(url, { signal: controller.signal }).then(
      (data: T) => { if (!controller.signal.aborted) setGot({ url, data }); },
      () => { if (!controller.signal.aborted) setGot({ url, failed: true }); },
    );
    return () => controller.abort();
  }, [url, active, tries, revision]);
  return { got: got?.url === url ? got : undefined, retry: () => setTries(tries + 1) };
}

interface Tree { filter: string; open: ReadonlySet<string>; shut: ReadonlySet<string>; repo?: MapRepo }

const BARE: Tree = { filter: "", open: new Set(), shut: new Set() };
// The Code tab and every open file draw the same list, so a file opened from it finds it as it was left.
const trees = new Map<string, { tree: Tree; top: number; hears: Set<() => void> }>();

function useTree(url: string) {
  const subscribe = useCallback((hear: () => void) => {
    const shared = trees.get(url) ?? { tree: BARE, top: 0, hears: new Set() };
    trees.set(url, shared);
    shared.hears.add(hear);
    return () => {
      shared.hears.delete(hear);
      if (!shared.hears.size) trees.delete(url);
    };
  }, [url]);
  const now = () => trees.get(url)?.tree ?? BARE;
  const set = (next: Partial<Tree>) => {
    const shared = trees.get(url);
    if (!shared) return;
    shared.tree = { ...shared.tree, ...next };
    for (const hear of shared.hears) hear();
  };
  return { tree: useSyncExternalStore(subscribe, now, now), set };
}

export function AllFiles({ base, worker, workers, active, color, current, onOpen }: { base: string; worker: string; workers: readonly MapWorker[]; active: boolean; color: (id: string) => string; current?: string; onOpen: (path: string) => void }) {
  const { t } = useI18n();
  const url = `${base}/repo?${new URLSearchParams({ worker })}`;
  const { got, retry } = useRead<MapRepo>(url, active, workers.find(row => row.id === worker)?.repoRevision);
  const { tree, set } = useTree(url);
  const { filter, open, shut } = tree;
  const repo = tree.repo ?? got?.data;
  const listed = repo?.paths;
  const changed = workers.find(at => at.id === worker)?.files;
  // The list is read once per open; the live changes keep it current after that.
  const paths = useMemo(() => {
    const all = new Set(Array.isArray(listed) ? listed : []);
    for (const file of changed ?? []) if (file.deleted) all.delete(file.path); else all.add(file.path);
    return [...all];
  }, [listed, changed]);
  const query = filter.trim().toLowerCase();
  const dirs = useMemo(() => fileTree(paths), [paths]);
  const rows = useMemo(() => treeRows(dirs, open, query, shut), [dirs, open, query, shut]);
  const marks = useMemo(() => {
    const found = new Map<string, MapWorker[]>();
    for (const at of workers) for (const file of at.files) found.set(file.path, [...found.get(file.path) ?? [], at]);
    return found;
  }, [workers]);
  const box = useRef<HTMLDivElement>(null);
  const reveal = useRef<string | undefined>(undefined);
  const [top, setTop] = useState(0);
  // A narrowed filter shrinks the list before the browser pulls the scroll back in.
  const at = Math.min(top, Math.max(0, rows.length * TREE_ROW - window.innerHeight));
  const first = Math.max(0, Math.floor(at / TREE_ROW) - TREE_OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((at + window.innerHeight) / TREE_ROW) + TREE_OVERSCAN);
  useEffect(() => { if (got?.data) set({ repo: got.data }); }, [url, got?.data]);
  useEffect(() => {
    if (!active || !current) return;
    reveal.current = current;
    const parts = current.split("/").slice(0, -1);
    set({ open: new Set([...open, ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))]) });
  }, [url, active, current]);
  useLayoutEffect(() => { if (active && box.current) box.current.scrollTop = trees.get(url)?.top ?? 0; }, [url, active]);
  useLayoutEffect(() => {
    const row = rows.findIndex(at => "path" in at && at.path === reveal.current);
    if (!box.current || row < 0) return;
    reveal.current = undefined;
    const { scrollTop, clientHeight } = box.current;
    if (row * TREE_ROW < scrollTop || (row + 1) * TREE_ROW > scrollTop + clientHeight) box.current.scrollTop = row * TREE_ROW - clientHeight / 2;
  });
  const flip = (paths: ReadonlySet<string>, path: string) => {
    const next = new Set(paths);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  };
  const toggle = (path: string) => set(query ? { shut: flip(shut, path) } : { open: flip(open, path) });
  return (
    <>
      <label className="code-filter">
        <Search size={14} aria-hidden />
        <input type="search" value={filter} onChange={event => set({ filter: event.target.value, shut: BARE.shut })} placeholder={t("code.filter")} aria-label={t("code.filter")} spellCheck={false} />
      </label>
      <div ref={box} className="code-scroll code-tree" onScroll={event => {
        const { scrollTop } = event.currentTarget;
        setTop(scrollTop);
        const shared = trees.get(url);
        if (active && shared) shared.top = scrollTop;
      }}>
        {first > 0 && <div style={{ height: first * TREE_ROW }} />}
        {rows.slice(first, last).map(row => "dir" in row ? (
          <button key={row.dir.path} type="button" className="code-tree-row hover:bg-raised/50" aria-expanded={row.open} style={{ paddingLeft: 10 + row.depth * 14 }} onClick={() => toggle(row.dir.path)}>
            {row.open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            <span>{row.dir.name}</span>
          </button>
        ) : (
          <button key={row.path} type="button" className="code-tree-row hover:bg-raised/50" aria-current={row.path === current || undefined} style={{ paddingLeft: 30 + row.depth * 14 }} title={row.path} onClick={() => onOpen(row.path)}>
            <span>{fileName(row.path)}</span>
            {marks.get(row.path)?.map(at => <i key={at.id} style={{ background: color(at.id) }} title={at.nick} />)}
          </button>
        ))}
        {last < rows.length && <div style={{ height: (rows.length - last) * TREE_ROW }} />}
        {got?.failed ? <p className="code-empty">{t("code.failed")} <button type="button" className="underline" onClick={retry}>{t("code.retry")}</button></p>
          : query && !rows.length && <p className="code-empty">{t("code.noMatch")}</p>}
        {repo?.partial && <p className="code-empty">{t("code.partial")}</p>}
      </div>
    </>
  );
}
