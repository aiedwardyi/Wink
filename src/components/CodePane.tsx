import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, Search } from "lucide-react";
import { sameName } from "../../shared/folders-pane";
import type { MapFile, MapRepo, MapSnapshot, MapWorker } from "../../shared/map-pane";
import type { MapFlow, MapPr } from "../../shared/map-flow";
import { agoText } from "@/lib/ago";
import { request } from "@/lib/api-request";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { keepUnchanged } from "@/lib/keep-unchanged";
import { Kept, keptPane } from "@/lib/kept";
import { mapClashes } from "@/lib/map-tree";
import { mapWorkerColor, mapWorkerSlots } from "@/lib/map-worker-colors";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { chipEffortLabel } from "@/lib/model-chip";
import { fileOpen, openFile } from "@/lib/open-file";
import type { KeptTab } from "@/lib/show-pane";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Counts, FilesToggle, Pr, Stream, fileName, folder, usePop, type StreamFile } from "./CodeParts";
import { PrPage, PrSwitch, usePrs, type CodePage } from "./CodePrs";
import { MENU_CLASS, menuKeyDown } from "./MessageMenu";
import { Segmented } from "./Segmented";
import { WORKER_STATUS, useSharedWorkers, type ShownRun } from "./WorkerRows";
import "./CodePane.css";

type View = "changed" | "all";
interface Dir { name: string; path: string; dirs: Dir[]; files: string[] }
type Row = { dir: Dir; depth: number; open: boolean } | { path: string; depth: number };

const RECONNECT = 5_000;
// .code-tree-row's height: All files mounts only the rows in view.
const TREE_ROW = 26;
const TREE_OVERSCAN = 20;
const FLOW_POLL = 30_000;

const byName = new Intl.Collator(undefined, { sensitivity: "base" }).compare;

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
  for (const path of dir.files) if (!query || sameName(path).includes(query)) out.push({ path, depth });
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

// The last snapshot per chat and project: a reopened Code shows it while its stream starts.
const snapshots = new Kept<MapSnapshot>();

function useSnapshot(url: string, active: boolean, project?: string | null) {
  const key = `${url}\0${project ?? ""}`;
  const [snapshot, setSnapshot] = useState<MapSnapshot | null>(() => snapshots.get(key)?.shown ?? null);
  const [failed, setFailed] = useState(false);
  const [live, setLive] = useState<string | null>(null);
  const [link, setLink] = useState(0);
  useEffect(() => {
    if (!active) return;
    let stream: EventSource;
    let reopen: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      stream = new EventSource(url);
      stream.onmessage = event => {
        try {
          const last = snapshots.get(key)?.shown;
          const next: MapSnapshot = JSON.parse(event.data);
          // After Wink restarts, a row stays as it last was until it is read again.
          next.workers = next.workers.map(worker => worker.reading ? { ...last?.workers.find(({ id }) => id === worker.id) ?? worker, reading: true } : worker);
          if (last && !last.reading && last.workers.length === next.workers.length && next.workers.every(({ id }) => last.workers.some(worker => worker.id === id))) delete next.reading;
          // The last visit stays until the whole answer is there: a first opening fills in row by row.
          if (next.reading && last && !last.reading) return;
          const data = keepUnchanged(last, next);
          if (!data.error) snapshots.set(key, data);
          setSnapshot(data);
          setFailed(Boolean(data.error));
          setLive(url);
        } catch { setFailed(true); }
      };
      stream.onerror = () => {
        setFailed(true);
        setLive(null);
        // A refused stream stays closed: only a dropped one reconnects by itself.
        if (stream.readyState === 2) reopen = setTimeout(connect, RECONNECT);
      };
    };
    connect();
    return () => { clearTimeout(reopen); stream.close(); setLive(null); };
  }, [url, key, active, link]);
  // The server knows a helper only while a stream is open: reads wait for its first snapshot.
  return { snapshot, failed, live: live === url, retry: () => setLink(link + 1) };
}

// How the checks stood is true only as it is read: a kept answer has no room for it.
type KeptFlow = MapFlow & { pr: MapPr & { checks: [] } | null };
const withoutChecks = (flow: MapFlow | null): KeptFlow | null => flow && { ...flow, pr: flow.pr && { ...flow.pr, checks: [] } };
const flows = new Kept<KeptFlow | null>();

function useFlow(base: string, worker: string, active: boolean) {
  const [flow, setFlow] = useState<{ worker: string; flow: MapFlow | null }>();
  useEffect(() => {
    if (!worker || !active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (cached?: boolean) => request(`${base}/flow?${new URLSearchParams({ worker, ...cached && { cached: "1" } })}`, { signal: controller.signal }).then((data: MapFlow | null) => {
      if (controller.signal.aborted) return;
      const kept = withoutChecks(data);
      if (data || !cached) { flows.set(`${base}\0${worker}`, kept); setFlow({ worker, flow: cached ? kept : data }); }
      if (!cached) timer = setTimeout(read, FLOW_POLL);
    }, () => {
      if (cached || controller.signal.aborted) return;
      setFlow(old => ({ worker, flow: withoutChecks(old?.worker === worker ? old.flow : null) }));
      timer = setTimeout(read, FLOW_POLL);
    });
    void read(true).then(() => read());
    return () => { controller.abort(); clearTimeout(timer); setFlow(old => old && { ...old, flow: withoutChecks(old.flow) }); };
  }, [base, worker, active]);
  return flow?.worker === worker ? flow.flow : flows.get(`${base}\0${worker}`)?.shown;
}

function useRead<T>(url: string | null, active: boolean, revision?: string) {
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

export const CodePane = keptPane(function CodePane({ botId, threadId, project, maximized, active = true, kept, viewSlot = null, botName = "" }: { botId: string; botName?: string; threadId?: string; project?: string | null; maximized?: boolean; active?: boolean; kept?: KeptTab; viewSlot?: HTMLElement | null }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const base = `/api/bots/${encodeURIComponent(botId)}/map`;
  const { snapshot, failed, live, retry } = useSnapshot(`${base}/live${threadId ? `?${new URLSearchParams({ thread: threadId })}` : ""}`, active, project);
  const reading = active && live;
  const workers = useMemo(() => snapshot?.workers ?? [], [snapshot]);
  const [picked, setPicked] = useState<string | null>(null);
  // Until it is known who wrote last, nobody stands on top.
  const opening = Boolean(snapshot?.reading);
  const helper = workers.find(worker => worker.id === picked) ?? (opening ? undefined : workers.reduce<MapWorker | undefined>((last, worker) => !last || worker.editedAt > last.editedAt ? worker : last, undefined));
  if (live && !opening && helper && helper.id !== picked) setPicked(helper.id);
  const ready = reading && (helper ? !helper.reading : !opening);
  const [page, setPage] = useState<CodePage | null>(null);
  const { list, here, retry: retryPrs } = usePrs(base, threadId, helper?.id ?? "", ready, page ? page === "prs" : !helper, project);
  const prs = failed && !here ? null : list?.shown;
  const waiting = Boolean(list && !list.confirmed && !list.shown.failed);
  // It opens on the list when no helper works, and stays where a live answer opened it.
  const opensList = Boolean(prs?.total && snapshot && !failed && !helper && !opening);
  if (!page && live && !waiting && opensList) setPage("prs");
  const tab = page ?? (opensList ? "prs" : "changes");
  const [commitPick, setCommitPick] = useState<{ worker: string; sha: string } | null>(null);
  const sha = helper && commitPick?.worker === helper.id ? commitPick.sha : null;
  const [view, setView] = useState<View>("changed");
  const [files, setFiles] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const [slots, setSlots] = useState<ReadonlyMap<string, number>>(() => new Map());
  const stream = useRef<HTMLDivElement>(null);
  const jump = useRef<string | null>(null);
  const [, repick] = useState(0);
  const flow = useFlow(base, helper?.git ? helper.id : "", ready);
  const { got: commit, retry: retryCommit } = useRead<{ files?: MapFile[] }>(helper && sha ? `${base}/commit?${new URLSearchParams({ worker: helper.id, sha })}` : null, ready);
  const runs = new Map((useSharedWorkers(threadId)?.runs ?? []).flatMap(shown => shown.run.sessionId ? [[shown.run.sessionId, shown] as const] : []));
  const clashes = useMemo(() => mapClashes(workers), [workers]);
  const next = mapWorkerSlots(slots, workers.map(worker => worker.id));
  if (next !== slots) setSlots(next);
  const color = (id: string) => mapWorkerColor(next.get(id) ?? -1);
  const nick = new Map(workers.map(worker => [worker.id, worker.nick]));

  // A picked file holds the top until the person takes over: diffs read only near the view, so the page grows under the pick as they land.
  useLayoutEffect(() => {
    const path = jump.current;
    const box = stream.current;
    if (!path || !box) return;
    const land = () => {
      if (jump.current !== path) return;
      const at = box.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
      if (at) box.scrollTop = at.offsetTop;
      else jump.current = null;
    };
    land();
    if (jump.current !== path || !("ResizeObserver" in globalThis)) return;
    const sized = new ResizeObserver(land);
    for (const section of box.querySelectorAll("[data-path]")) sized.observe(section);
    const release = () => { jump.current = null; };
    const input = ["wheel", "pointerdown", "keydown", "focusin"] as const;
    for (const name of input) box.addEventListener(name, release, { passive: true });
    return () => {
      sized.disconnect();
      for (const name of input) box.removeEventListener(name, release);
    };
  });

  const listing = Boolean(prs) && tab === "prs";
  const frame = (body: ReactNode) => <section className="verify-watch-frame code-pane" data-kept={kept} inert={kept ? true : undefined} data-maximized={maximized || undefined} aria-busy={(reading ? waiting || opening : active && !failed) || undefined}>
    {prs && <PrSwitch total={prs.total} page={tab} onPage={setPage} slot={phone ? null : viewSlot} />}
    {list && prs && listing && <PrPage list={list} chat={{ botId, threadId, botName, phone }} onRetry={retryPrs} />}
    {(helper || !listing) && <div className="code-changes" data-kept={listing || undefined}>{body}</div>}
  </section>;
  if (!helper) {
    if (opening && !failed) return frame(
      <>
        <header className="code-bar">
          <Picker workers={workers} color={color} runs={runs} onPick={worker => setPicked(worker.id)} />
          <Pr flow={flow} />
          <span className="verify-watch-grow" />
          <FilesToggle on={files} onChange={setFiles} />
        </header>
        <div className="code-body"><div className="code-stream"><p className="code-empty">{t("code.loading")}</p></div></div>
      </>,
    );
    return frame(
      <p className="code-empty">
        {failed ? <>{t("code.failed")} <button type="button" className="underline" onClick={retry}>{t("code.retry")}</button></>
          : snapshot ? <>{t("code.noHelpers")}<br />{t("code.noHelpersHint")}{snapshot.folder && <><br /><span title={snapshot.folder}>{t("chat.launchFolder", { folder: snapshot.folder })}</span></>}</> : t("code.loading")}
      </p>,
    );
  }

  const shown = sha ? commit?.data?.files ?? [] : helper.files;
  const listed: StreamFile[] = shown.map(file => ({
    file,
    url: `${base}/file?${new URLSearchParams({ worker: helper.id, path: file.path, ...sha && { sha } })}`,
    cacheKey: [base, helper.id, file.path, ...sha ? [sha] : [file.added, file.removed, file.stamp ?? helper.revision ?? helper.editedAt]].join("\0"),
    also: clashes.find(clash => clash.path === file.path)?.ids.filter(id => id !== helper.id).map(id => nick.get(id)).join(", "),
  }));
  const note = helper.reading && !helper.git ? t("code.loading")
    : !helper.git ? "gitMissing" in helper && helper.gitMissing ? t("engineConnect.gitFailed", { name: "Wink" }) : t("code.notGit")
    : helper.error || commit?.failed ? <>{t("code.failed")} <button type="button" className="underline" onClick={helper.error ? retry : retryCommit}>{t("code.retry")}</button></>
      : sha && !commit ? t("code.loading")
        : !shown.length ? t("code.noChanges") : null;
  const follow = () => {
    const box = stream.current;
    if (!box) return;
    // A file picked near the end can't scroll to the top, so while the pick holds, its own scrolls keep it.
    if (jump.current) return;
    let at: string | null = null;
    for (const section of box.querySelectorAll<HTMLElement>("[data-path]")) {
      if (section.offsetTop > box.scrollTop + 1) break;
      at = section.dataset.path ?? null;
    }
    setCurrent(at);
  };
  const toTop = () => {
    jump.current = null;
    setCurrent(null);
    if (stream.current) stream.current.scrollTop = 0;
    if (phone) setFiles(false);
  };
  const pickFile = (path: string) => {
    setCurrent(path);
    jump.current = path;
    // Picking the file already marked still scrolls to it.
    repick(count => count + 1);
    if (phone) setFiles(false);
  };
  const tap = (path: string, at?: string | null) => {
    const src = `${base}/raw?${new URLSearchParams({ worker: helper.id, path, ...at && { sha: at } })}`;
    const open = fileOpen(path);
    if (open !== "download" && open !== "page") return openFile({ threadId, path, src });
    void readsAsText(src).then(text => openFile({ threadId, path, src, text }));
  };
  const marks = new Map<string, string[]>();
  for (const worker of workers) for (const file of worker.files) marks.set(file.path, [...marks.get(file.path) ?? [], worker.id]);
  const on = current ?? shown[0]?.path ?? null;
  return frame(
    <>
      <header className="code-bar">
        <Picker workers={workers} helper={helper} color={color} runs={runs} onPick={worker => { setPicked(worker.id); setCommitPick(null); toTop(); }} />
        <Pr flow={flow} />
        <span className="verify-watch-grow" />
        <FilesToggle on={files} onChange={setFiles} />
      </header>
      <div className="code-body">
        {!(phone && files) && (
          <div ref={stream} className="code-stream" onScroll={follow}>
            {note ? <p className="code-empty">{note}</p> : <Stream files={listed} active={ready && !listing} root={stream} onOpen={path => tap(path, sha)} />}
          </div>
        )}
        {files && (
          <nav className="code-rail" aria-label={t("code.files")}>
            <div className="code-switch">
              <Segmented label={t("code.view")} value={view} options={[{ id: "changed", label: t("code.changed") }, { id: "all", label: t("code.allFiles") }]} onChange={setView} />
            </div>
            {view === "all" ? <AllFiles url={`${base}/repo?${new URLSearchParams({ worker: helper.id })}`} active={ready && !listing} worker={helper} marks={marks} color={color} nick={nick} onOpen={tap} /> : (
              <>
                <div className="code-rail-files">
                  {phone && note && <p className="code-empty">{note}</p>}
                  {listed.map(({ file, also }) => (
                    <button key={file.path} type="button" className="code-rail-file hover:bg-raised/50" aria-current={on === file.path || undefined} title={file.path} onClick={() => pickFile(file.path)}>
                      <span className="code-name">{fileName(file.path)}</span>
                      <span className="code-counts">
                        {also && <i className="code-rail-clash" title={t("code.clashTitle", { nick: also })} />}
                        <Counts file={file} />
                      </span>
                      <span className="code-dir">{folder(file.path)}</span>
                    </button>
                  ))}
                  {!sha && helper.more ? <p className="code-empty">{t(helper.more === 1 ? "chat.folder.moreOne" : "chat.folder.more", { count: helper.more })} <button type="button" className="underline" onClick={() => setView("all")}>{t("code.allFiles")}</button></p> : null}
                </div>
                {flow?.commits.length ? <Commits flow={flow} sha={sha} onCommit={pick => { setCommitPick(pick ? { worker: helper.id, sha: pick } : null); toTop(); }} /> : null}
              </>
            )}
          </nav>
        )}
      </div>
      {failed && <div className="verify-watch-pill" role="status">{t("code.failed")} <button type="button" className="ml-1 underline" onClick={retry}>{t("code.retry")}</button></div>}
    </>,
  );
});

function Commits({ flow, sha, onCommit }: { flow: MapFlow; sha: string | null; onCommit: (sha: string | null) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const now = Date.now();
  return (
    <div className="code-commits">
      <button type="button" className="code-commits-head hover:bg-raised/50" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        <span>{t("code.commits")}</span>
        <span className="code-commits-count">{flow.commits.length}</span>
      </button>
      {open && (
        <>
          <button type="button" className="code-commit hover:bg-raised/50" aria-current={!sha || undefined} onClick={() => onCommit(null)}>
            <span className="code-commit-subject">{t("code.allChanges")}</span>
          </button>
          {flow.commits.map(commit => (
            <button key={commit.sha} type="button" className="code-commit hover:bg-raised/50" aria-current={sha === commit.sha || undefined} title={commit.subject} onClick={() => onCommit(commit.sha)}>
              <span className="code-commit-subject">{commit.subject}</span>
              <span className="code-commit-meta">{commit.sha.slice(0, 7)}{commit.at ? ` · ${agoText(commit.at, now, t)}` : ""}</span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}

function AllFiles({ url, active, worker, marks, color, nick, onOpen }: { url: string; active: boolean; worker: MapWorker; marks: ReadonlyMap<string, string[]>; color: (id: string) => string; nick: ReadonlyMap<string, string>; onOpen: (path: string) => void }) {
  const { t } = useI18n();
  const { files: changed, repoRevision } = worker;
  const { got, retry } = useRead<MapRepo>(url, active, repoRevision);
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const query = sameName(filter.trim());
  const [shut, setShut] = useState<{ query: string; paths: ReadonlySet<string> }>(() => ({ query, paths: new Set() }));
  if (shut.query !== query) setShut({ query, paths: new Set() });
  const listed = got?.data?.paths;
  // Keep the last listing visible while a new one loads for the same worker.
  const paths = useMemo(() => {
    const all = new Set(Array.isArray(listed) ? listed : []);
    for (const file of changed) if (file.deleted) all.delete(file.path); else all.add(file.path);
    return [...all];
  }, [listed, changed]);
  const tree = useMemo(() => fileTree(paths), [paths]);
  const rows = useMemo(() => treeRows(tree, open, query, shut.paths), [tree, open, query, shut.paths]);
  const [top, setTop] = useState(0);
  // A narrowed filter shrinks the list before the browser pulls the scroll back in.
  const at = Math.min(top, Math.max(0, rows.length * TREE_ROW - window.innerHeight));
  const first = Math.max(0, Math.floor(at / TREE_ROW) - TREE_OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((at + window.innerHeight) / TREE_ROW) + TREE_OVERSCAN);
  const flip = (paths: ReadonlySet<string>, path: string) => {
    const next = new Set(paths);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  };
  const toggle = (path: string) => query ? setShut(at => ({ ...at, paths: flip(at.paths, path) })) : setOpen(current => flip(current, path));
  return (
    <>
      <label className="code-filter">
        <Search size={14} aria-hidden />
        <input type="search" value={filter} onChange={event => setFilter(event.target.value)} placeholder={t("code.filter")} aria-label={t("code.filter")} spellCheck={false} />
      </label>
      <div className="code-scroll code-tree" onScroll={event => setTop(event.currentTarget.scrollTop)}>
        {first > 0 && <div style={{ height: first * TREE_ROW }} />}
        {rows.slice(first, last).map(row => "dir" in row ? (
          <button key={row.dir.path} type="button" className="code-tree-row hover:bg-raised/50" aria-expanded={row.open} style={{ paddingLeft: 10 + row.depth * 14 }} onClick={() => toggle(row.dir.path)}>
            {row.open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            <span>{row.dir.name}</span>
          </button>
        ) : (
          <button key={row.path} type="button" className="code-tree-row hover:bg-raised/50" style={{ paddingLeft: 30 + row.depth * 14 }} title={row.path} onClick={() => onOpen(row.path)}>
            <span>{fileName(row.path)}</span>
            {marks.get(row.path)?.map(id => <i key={id} style={{ background: color(id) }} title={nick.get(id)} />)}
          </button>
        ))}
        {last < rows.length && <div style={{ height: (rows.length - last) * TREE_ROW }} />}
        {got?.failed ? <p className="code-empty">{t("code.failed")} <button type="button" className="underline" onClick={retry}>{t("code.retry")}</button></p>
          : query && !rows.length && <p className="code-empty">{t("code.noMatch")}</p>}
        {got?.data?.partial && <p className="code-empty">{t("code.partial")}</p>}
      </div>
    </>
  );
}

function Picker({ workers, helper, color, runs, onPick }: { workers: readonly MapWorker[]; helper?: MapWorker; color: (id: string) => string; runs: ReadonlyMap<string, ShownRun>; onPick: (worker: MapWorker) => void }) {
  const { t } = useI18n();
  const pop = usePop();
  return (
    <>
      <button ref={pop.opener} type="button" className="code-pick hover:bg-raised/50" aria-haspopup="menu" aria-expanded={pop.at ? true : undefined} title={t("code.worker")} onClick={pop.toggle}>
        {helper && <i style={{ background: color(helper.id) }} />}
        <b>{helper?.nick ?? t("code.worker")}</b>
        <ChevronDown size={14} aria-hidden />
      </button>
      {pop.at && createPortal(
        <div ref={pop.menu} role="menu" aria-label={t("code.worker")} className={cn(MENU_CLASS, "code-pop z-[60] w-80 animate-none overflow-y-auto")} style={{ left: pop.at.left, top: pop.at.top, maxHeight: `calc(100dvh - ${pop.at.top + 8}px)` }} onKeyDown={event => menuKeyDown(pop.menu, event)}>
          {workers.map(worker => {
            const shown = runs.get(worker.id);
            const run = shown?.run;
            return (
          <button key={worker.id} data-list-press={worker.id} type="button" role="menuitemradio" aria-checked={worker.id === helper?.id} className={cn("code-pick-row", MENU_ITEM_HOVER)} onClick={() => { pop.close(); onPick(worker); }}>
                <i style={{ background: color(worker.id) }} />
                <b>{worker.nick}</b>
                <span className="code-model">{run?.model && [run.model, run.effort && chipEffortLabel(run.effort, t)].filter(Boolean).join(" · ")}</span>
                {shown && <span className={cn("code-state", WORKER_STATUS[shown.state].text)}>{t(WORKER_STATUS[shown.state].key)}</span>}
                {worker.id === helper?.id ? <Check size={14} aria-hidden /> : <span className="code-pick-none" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}
