// Adapted from T3 Code v0.1.16 ChatRightPanel, DiffPanelShell and DiffPanel. MIT, see lab/t3/T3-LICENSE.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronsDownUp, ChevronsUpDown, Columns2, FolderTree, RefreshCw, WrapText } from "lucide-react";
import type { CodeViewHandle } from "@pierre/diffs/react";
import type { ProjectDiff, ProjectFile } from "../../shared/map-pane";
import { clientId, fetchResponse } from "@/lib/api-request";
import { useI18n } from "@/lib/i18n";
import { Picker, useCodeWorkers } from "./CodePane";
import { Pr } from "./CodeParts";
import { openMapFile } from "./CodeTree";
import { FileExplorerPane } from "./FileExplorerPane";
import { parseChanges, StyledDiffCodeView } from "./StyledDiffCodeView";
import "./ChatRightPanel.css";

interface Props {
  botId: string;
  threadId?: string;
  maximized?: boolean;
  active: boolean;
  kept?: boolean;
}

const LIVE_REFRESH_MIN_INTERVAL_MS = 10_000;

function useProjectRead<T>(url: string | null, active: boolean, refresh: string) {
  const [result, setResult] = useState<{ url: string; data?: T; failed?: boolean }>();
  const last = useRef({ url: "", time: 0, refresh: "", tag: "" });
  useEffect(() => {
    if (!active || !url) return;
    const controller = new AbortController();
    let timer: number;
    const read = async () => {
      try {
        const tag = last.current.url === url ? last.current.tag : "";
        const response = await fetchResponse(url, {
          signal: controller.signal,
          headers: { "x-wink-client": clientId(), ...tag && { "If-None-Match": tag } },
        });
        if (!response.ok && response.status !== 304) throw new Error("Could not load project");
        const data: T | undefined = response.ok ? await response.json() : undefined;
        if (controller.signal.aborted) return;
        last.current = { url, time: Date.now(), refresh, tag: response.headers.get("ETag") ?? "" };
        if (data) setResult({ url, data });
      } catch {
        if (controller.signal.aborted) return;
        last.current.tag = "";
        setResult({ url, failed: true });
      }
      timer = window.setTimeout(read, LIVE_REFRESH_MIN_INTERVAL_MS);
    };
    const wait = last.current.url === url && last.current.refresh === refresh
      ? LIVE_REFRESH_MIN_INTERVAL_MS - (Date.now() - last.current.time) : 0;
    timer = window.setTimeout(read, Math.max(0, wait));
    return () => { clearTimeout(timer); controller.abort(); };
  }, [url, active, refresh]);
  return result?.url === url ? result : undefined;
}

function areAllDiffFilesCollapsed(paths: readonly string[], collapsed: ReadonlySet<string>) {
  return paths.length > 0 && paths.every(path => collapsed.has(path));
}

function toggleAllDiffFiles(paths: readonly string[], collapsed: ReadonlySet<string>) {
  const collapse = !areAllDiffFilesCollapsed(paths, collapsed);
  const next = new Set(collapsed);
  for (const path of paths) {
    if (collapse) next.add(path);
    else next.delete(path);
  }
  return next;
}

const DiffPanel = memo(function DiffPanel({ base, active, revision, files, setFiles }: {
  base: string;
  active: boolean;
  revision?: string;
  files: boolean;
  setFiles: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [split, setSplit] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [path, setPath] = useState<string>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const viewer = useRef<CodeViewHandle<undefined, undefined>>(null);
  const reveal = useRef<string | undefined>(undefined);
  const version = `${refresh}:${revision ?? ""}`;
  const diff = useProjectRead<ProjectDiff>(base, active && !path, version);
  const file = useProjectRead<ProjectFile>(path ? base + "&" + new URLSearchParams({ path }) : null, active, version);
  const changes = useMemo(() => parseChanges(diff?.data), [diff?.data]);
  const paths = useMemo(() => changes.files.map(file => file.name), [changes]);
  const allCollapsed = areAllDiffFilesCollapsed(paths, collapsed);
  const foldLabel = t(allCollapsed ? "usage.desk.expandAll" : "usage.desk.collapseAll");
  const select = (name: string, changed: boolean) => {
    const [map, search] = base.split("/project?");
    const query = new URLSearchParams(search);
    const thread = query.get("threadId");
    if (!changed && window.ogb && thread) {
      return openMapFile(map, query.get("worker") ?? "", thread, name);
    }
    if (!changed) return setPath(name);
    // Repainting an unchanged diff can restore its old scroll position over the jump.
    if (!path && !collapsed.has(name) && viewer.current) {
      viewer.current.scrollTo({ type: "item", id: name, align: "start" });
      return;
    }
    reveal.current = name;
    setPath(undefined);
    setCollapsed(current => { const next = new Set(current); next.delete(name); return next; });
  };
  useEffect(() => {
    if (!reveal.current || !viewer.current || path) return;
    viewer.current.scrollTo({ type: "item", id: reveal.current, align: "start" });
    reveal.current = undefined;
  }, [collapsed, path, changes]);

  const retry = () => setRefresh(value => value + 1);
  const result = path ? file : diff;
  const message = !result ? t("show.loading")
    : result.failed ? t("code.failed")
    : path ? file?.data?.binary ? t("code.binary") : null
    : !diff?.data?.git ? t("code.notGit")
    : !paths.length && !changes.raw && !diff.data.capped ? t("code.noChanges") : null;

  return (
    <div className="project-diff">
      <div className="project-toolbar">
        <button type="button" aria-pressed={!path} onClick={() => { setPath(undefined); setFiles(false); }}>{t("code.diff")}</button>
        <button type="button" aria-expanded={files} onClick={() => setFiles(!files)}><FolderTree size={15} aria-hidden />{t("code.files")}</button>
        <span className="flex-1" />
        {!path && paths.length > 0 && <>
          <button type="button" aria-label={foldLabel} title={foldLabel} onClick={() => setCollapsed(toggleAllDiffFiles(paths, collapsed))}>
            {allCollapsed ? <ChevronsUpDown size={16} /> : <ChevronsDownUp size={16} />}
          </button>
          <button type="button" aria-label={t("code.split")} title={t("code.split")} aria-pressed={split} onClick={() => setSplit(!split)}><Columns2 size={16} /></button>
        </>}
        <button type="button" aria-label={t("code.wrap")} title={t("code.wrap")} aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={16} /></button>
        <button type="button" aria-label={t("terminal.refresh")} title={t("terminal.refresh")} onClick={retry}><RefreshCw size={15} /></button>
      </div>
      <div className="project-row" data-no-swipe>
        <div className="project-code">
          {message ? <p className="project-note" role="status">{message} {result?.failed && <button type="button" className="underline" onClick={retry}>{t("code.retry")}</button>}</p>
            : !path && changes.raw ? <pre className="overflow-auto p-3">{changes.raw}</pre>
            : <StyledDiffCodeView key={path ?? ""} viewerRef={viewer} files={changes.files} preview={path ? file?.data : undefined}
                collapsed={collapsed} onToggle={name => setCollapsed(current => toggleAllDiffFiles([name], current))}
                split={split} wrap={wrap} />}
          {result?.data?.capped && <p className="project-note">{t("code.limited")}</p>}
        </div>
        {files && diff && <FileExplorerPane base={base} active={active} refresh={version} changes={changes.files} onSelect={select} onClose={() => setFiles(false)} />}
      </div>
    </div>
  );
});

export default memo(function ChatRightPanel({ botId, threadId, maximized, active, kept }: Props) {
  const map = `/api/bots/${encodeURIComponent(botId)}/map`;
  const [files, setFiles] = useState(false);
  // A brief visit to another tab keeps the stream that authorizes worker reads.
  const [warm, setWarm] = useState(active);
  useEffect(() => {
    if (active) { setWarm(true); return; }
    const timer = window.setTimeout(() => setWarm(false), 1500);
    return () => clearTimeout(timer);
  }, [active]);
  const { workers, helper, setPicked, color, flow, reading, failed } = useCodeWorkers(map, warm, true);
  const query = new URLSearchParams({ threadId: threadId ?? "" });
  if (helper) query.set("worker", helper.id);
  const base = `${map}/project?${query}`;
  return (
    <section className="verify-watch-frame chat-right-panel code-pane" data-kept={kept} data-maximized={maximized || undefined}>
      {helper && <header className="code-bar">
        <Picker workers={workers} helper={helper} color={color} threadId={threadId} onPick={worker => setPicked(worker.id)} />
        <Pr flow={flow} />
      </header>}
      <DiffPanel key={base} base={base} active={reading || (warm && failed && !helper)} revision={helper?.revision} files={files} setFiles={setFiles} />
    </section>
  );
});
