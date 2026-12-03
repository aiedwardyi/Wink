import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import type { MapFile, MapWorker } from "../../shared/map-pane";
import type { MapFlow } from "../../shared/map-flow";
import { agoText } from "@/lib/ago";
import { request } from "@/lib/api-request";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { useSnapshot } from "@/lib/map-live";
import { mapClashes } from "@/lib/map-tree";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { chipEffortLabel } from "@/lib/model-chip";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Counts, FilesToggle, Pr, Stream, fileName, folder, useNarrow, usePop, type StreamFile } from "./CodeParts";
import { AllFiles, openMapFile, useRead } from "./CodeTree";
import { MENU_CLASS, menuKeyDown } from "./MessageMenu";
import { Segmented } from "./Segmented";
import { WORKER_STATUS, useSharedWorkers, type ShownRun } from "./WorkerRows";
import "./CodePane.css";

type View = "changed" | "all";

const FLOW_POLL = 30_000;

function useFlow(base: string, worker: string, active: boolean) {
  const [flow, setFlow] = useState<{ worker: string; flow: MapFlow | null }>();
  useEffect(() => {
    if (!worker || !active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (cached?: boolean) => request(`${base}/flow?${new URLSearchParams({ worker, ...cached && { cached: "1" } })}`, { signal: controller.signal }).then((data: MapFlow | null) => {
      if (controller.signal.aborted) return;
      if (data || !cached) setFlow({ worker, flow: data });
      if (!cached && data?.pr?.state !== "merged" && data?.pr?.state !== "closed") timer = setTimeout(read, FLOW_POLL);
    }, () => { if (!cached && !controller.signal.aborted) timer = setTimeout(read, FLOW_POLL); });
    void read(true).then(() => read());
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, worker, active]);
  return flow?.worker === worker ? flow.flow : undefined;
}

export function CodePane({ botId, threadId, maximized, active = true, kept }: { botId: string; threadId?: string; maximized?: boolean; active?: boolean; kept?: boolean }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const base = `/api/bots/${encodeURIComponent(botId)}/map`;
  const { snapshot, failed, live, retry, color } = useSnapshot(base, active);
  const reading = active && live;
  const workers = useMemo(() => snapshot?.workers ?? [], [snapshot]);
  const [picked, setPicked] = useState<string | null>(null);
  const helper = workers.find(worker => worker.id === picked) ?? workers.reduce<MapWorker | undefined>((last, worker) => !last || worker.editedAt > last.editedAt ? worker : last, undefined);
  if (helper && helper.id !== picked) setPicked(helper.id);
  const [commitPick, setCommitPick] = useState<{ worker: string; sha: string } | null>(null);
  const sha = helper && commitPick?.worker === helper.id ? commitPick.sha : null;
  const [view, setView] = useState<View>("changed");
  const [current, setCurrent] = useState<string | null>(null);
  const { ref, narrow } = useNarrow();
  const [rail, setRail] = useState(true);
  const [list, setList] = useState<boolean | null>(null);
  const files = narrow ? list ?? current === null : rail;
  const stream = useRef<HTMLDivElement>(null);
  const jump = useRef<string | null>(null);
  const pinned = useRef(false);
  const flow = useFlow(base, helper?.git ? helper.id : "", reading);
  const { got: commit, retry: retryCommit } = useRead<{ files?: MapFile[] }>(helper && sha ? `${base}/commit?${new URLSearchParams({ worker: helper.id, sha })}` : null, reading);
  const runs = new Map((useSharedWorkers(threadId)?.runs ?? []).flatMap(shown => shown.run.sessionId ? [[shown.run.sessionId, shown] as const] : []));
  const clashes = useMemo(() => mapClashes(workers), [workers]);
  const nick = new Map(workers.map(worker => [worker.id, worker.nick]));

  useLayoutEffect(() => {
    const path = jump.current;
    const box = stream.current;
    if (!path || !box) return;
    jump.current = null;
    const at = box.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
    if (at) box.scrollTop = at.offsetTop;
  });

  const frame = (body: ReactNode) => <section ref={ref} className="verify-watch-frame code-pane" data-kept={kept} data-maximized={maximized || undefined}>{body}</section>;
  if (!helper) {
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
    cacheKey: [base, helper.id, file.path, ...sha ? [sha] : [file.added, file.removed, helper.editedAt]].join("\0"),
    also: clashes.find(clash => clash.path === file.path)?.ids.filter(id => id !== helper.id).map(id => nick.get(id)).join(", "),
  }));
  const note = !helper.git ? t("code.notGit")
    : helper.error || commit?.failed ? <>{t("code.failed")} <button type="button" className="underline" onClick={helper.error ? retry : retryCommit}>{t("code.retry")}</button></>
      : sha && !commit ? t("code.loading")
        : !shown.length ? t("code.noChanges") : null;
  const follow = () => {
    const box = stream.current;
    if (!box) return;
    // A file picked near the end can't scroll to the top, so the jump's own scroll keeps the pick.
    if (pinned.current) { pinned.current = false; return; }
    let at: string | null = null;
    for (const section of box.querySelectorAll<HTMLElement>("[data-path]")) {
      if (section.offsetTop > box.scrollTop + 1) break;
      at = section.dataset.path ?? null;
    }
    setCurrent(at);
  };
  const toTop = (list: boolean | null) => {
    setCurrent(null);
    if (stream.current) stream.current.scrollTop = 0;
    setList(list);
  };
  const pickFile = (path: string) => {
    setCurrent(path);
    jump.current = path;
    pinned.current = true;
    setList(false);
  };
  const tap = (path: string, at?: string | null) => openMapFile(base, helper.id, threadId, path, at);
  const on = current ?? shown[0]?.path ?? null;
  return frame(
    <>
      <header className="code-bar">
        <Picker workers={workers} helper={helper} color={color} runs={runs} onPick={worker => { setPicked(worker.id); setCommitPick(null); toTop(!phone && (narrow || null)); }} />
        <Pr flow={flow} />
        <span className="verify-watch-grow" />
        <FilesToggle on={files} onChange={narrow ? setList : setRail} />
      </header>
      <div className="code-body">
        {!(phone && files) && (
          <div ref={stream} className="code-stream" hidden={narrow && files} onScroll={follow}>
            {note ? <p className="code-empty">{note}</p> : <Stream files={listed} onOpen={path => tap(path, sha)} />}
          </div>
        )}
        {files && (
          <nav className="code-rail" aria-label={t("code.files")}>
            <div className="code-switch">
              <Segmented label={t("code.view")} value={view} options={[{ id: "changed", label: t("code.changed") }, { id: "all", label: t("code.allFiles") }]} onChange={setView} />
            </div>
            {view === "all" ? <AllFiles base={base} worker={helper.id} workers={workers} active={reading} color={color} onOpen={tap} /> : (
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
                {flow?.commits.length ? <Commits flow={flow} sha={sha} onCommit={pick => { setCommitPick(pick ? { worker: helper.id, sha: pick } : null); toTop(false); }} /> : null}
              </>
            )}
          </nav>
        )}
      </div>
      {failed && <div className="verify-watch-pill" role="status">{t("code.failed")} <button type="button" className="ml-1 underline" onClick={retry}>{t("code.retry")}</button></div>}
    </>,
  );
}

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

function Picker({ workers, helper, color, runs, onPick }: { workers: readonly MapWorker[]; helper: MapWorker; color: (id: string) => string; runs: ReadonlyMap<string, ShownRun>; onPick: (worker: MapWorker) => void }) {
  const { t } = useI18n();
  const pop = usePop();
  return (
    <>
      <button ref={pop.opener} type="button" className="code-pick hover:bg-raised/50" aria-haspopup="menu" aria-expanded={pop.at ? true : undefined} title={t("code.worker")} onClick={pop.toggle}>
        <i style={{ background: color(helper.id) }} />
        <b>{helper.nick}</b>
        <ChevronDown size={14} aria-hidden />
      </button>
      {pop.at && createPortal(
        <div ref={pop.menu} role="menu" aria-label={t("code.worker")} className={cn(MENU_CLASS, "code-pop z-[60] w-80 animate-none")} style={{ left: pop.at.left, top: pop.at.top }} onKeyDown={event => menuKeyDown(pop.menu, event)}>
          {workers.map(worker => {
            const shown = runs.get(worker.id);
            const run = shown?.run;
            return (
              <button key={worker.id} type="button" role="menuitemradio" aria-checked={worker.id === helper.id} className={cn("code-pick-row", MENU_ITEM_HOVER)} onClick={() => { pop.close(); onPick(worker); }}>
                <i style={{ background: color(worker.id) }} />
                <b>{worker.nick}</b>
                <span className="code-model">{run?.model && [run.model, run.effort && chipEffortLabel(run.effort, t)].filter(Boolean).join(" · ")}</span>
                {shown && <span className={cn("code-state", WORKER_STATUS[shown.state].text)}>{t(WORKER_STATUS[shown.state].key)}</span>}
                {worker.id === helper.id ? <Check size={14} aria-hidden /> : <span className="code-pick-none" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}
