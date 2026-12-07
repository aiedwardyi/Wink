import { useEffect, useState, type KeyboardEvent, type ReactElement } from "react";
import { CodeXml, Download, ExternalLink, FileText } from "lucide-react";
import { fileText, keepMine, loadTheirs, readDisk, saveDraft, useFileState } from "@/lib/file-drafts";
import { activeLocale, useI18n } from "@/lib/i18n";
import { useSnapshot } from "@/lib/map-live";
import { openOutside, saveFile } from "@/lib/open-file";
import { showName, type MapFileAt, type ShowItem } from "@/lib/show-pane";
import { lazyView } from "@/lib/stale-build";
import { FilesToggle, useNarrow } from "./CodeParts";
import { AllFiles, openMapFile } from "./CodeTree";
import { LazyView } from "./LazyView";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { useSharedWorkers } from "./WorkerRows";
import "./CodePane.css";

// Far larger than the tab it fills, so nothing loads it before the file's text is on screen.
const CodeEditor = lazyView(async () => {
  // Monaco reads its words once, as it loads
  if (activeLocale() === "ko") await import("monaco-editor-core/esm/nls.messages.ko.js");
  return import("./CodeEditor");
});

// By the letter typed, as the editor's own keys go; a Hangul one is told by its place.
const isSave = (event: KeyboardEvent) => (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (/^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === "s" : event.code === "KeyS");

/** A Code tab file in its own tab: the editor, and the list it came from. `plain` shows one the server will not save. */
export default function CodeFile({ item, at, busy, active, maximized, kept, plain }: { item: ShowItem; at: MapFileAt; busy: boolean; active: boolean; maximized: boolean; kept?: boolean; plain: ReactElement }) {
  const { t } = useI18n();
  const { src, base, worker, path } = at;
  const name = showName(path);
  const { kind, changed, mine, path: disk, error } = useFileState(src);
  const { snapshot, failed, live, color } = useSnapshot(base, active);
  const [settled, setSettled] = useState(false);
  const [seen, setSeen] = useState(false);
  const [painted, setPainted] = useState(false);
  const [ready, setReady] = useState(false);
  const [vscode, setVscode] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const { ref, narrow } = useNarrow();
  const [rail, setRail] = useState(false);
  const [list, setList] = useState(false);
  const runs = useSharedWorkers(item.threadId)?.runs ?? [];
  const workers = snapshot?.workers ?? [];
  const text = kind === "text";

  // Any change the stream tells of may be to this file. One the tab has not shown as text is read as it opens, and no more.
  const told = kind === "other" && !seen ? null : snapshot;
  if (text && !seen) setSeen(true);
  useEffect(() => {
    if (!active) return;
    let here = true;
    void readDisk(src).then(() => { if (here) setSettled(live || failed); });
    return () => { here = false; };
  }, [src, active, told, live, failed]);

  useEffect(() => {
    if (!text) return;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setPainted(true)); });
    return () => cancelAnimationFrame(frame);
  }, [text]);

  useEffect(() => { window.ogb?.hasVsCode?.().then(setVscode, () => {}); }, []);

  // Paths are each checkout's own, so only a helper in this one can have changed this file.
  const root = workers.find(at => at.id === worker)?.root;
  // A save from here puts the file among its helper's changes: while the disk holds that save, it names no one new.
  const changers = workers.filter(at => root && at.root === root && (at.path === path || at.files.some(file => file.path === path)));
  const touched = changers.map(at => at.id).join("\n");
  const [touchers, setTouchers] = useState(touched);
  if (!mine && touchers !== touched) setTouchers(touched);
  const nick = workers.filter(({ id }) => touchers.split("\n").includes(id) && (id.startsWith("self-") ? busy : runs.some(({ run, state }) => run.sessionId === id && state === "working"))).map(at => at.nick).join(", ");

  if (kind === "other" || (kind === "failed" && settled)) return plain;

  const gone = snapshot !== null && !workers.some(at => at.id === worker);
  const files = !gone && (narrow ? list : rail);
  const act = (run: (onError: (message: string) => void) => void) => { setActionError(null); run(setActionError); };
  const save = (event: KeyboardEvent) => {
    if (!isSave(event)) return;
    event.preventDefault();
    event.stopPropagation();
    void saveDraft(src);
  };
  const problem = error ?? actionError;
  return (
    <div ref={ref} className="verify-watch-frame show-frame code-pane" data-kind="text" data-maximized={maximized || undefined} data-kept={kept} onKeyDownCapture={save}>
      <div className="verify-watch-bar show-frame-bar">
        <FileText size={14} aria-hidden="true" className="show-frame-icon" />
        <span className="show-frame-name" title={item.path}>{name}</span>
        {nick && <span className="code-clash" title={t("code.clashTitle", { nick })}>{t("code.clash", { nick })}</span>}
        {!gone && <FilesToggle on={files} onChange={narrow ? setList : setRail} />}
        {vscode && disk && (
          <button type="button" className="code-toggle hover:bg-raised/50" aria-label={t("code.vscode")} title={t("code.vscode")} onClick={() => act(onError => { window.ogb?.openInVsCode?.(disk).catch(() => onError(t("code.vscodeFailed"))); })}>
            <CodeXml size={15} aria-hidden />
            {!narrow && <span>VS Code</span>}
          </button>
        )}
        <button type="button" className="verify-watch-icon" onClick={() => act(onError => saveFile(src, name, undefined, undefined, onError))} aria-label={t("show.save")} title={t("show.save")}><Download size={14} /></button>
        <button type="button" className="verify-watch-icon" onClick={() => act(onError => openOutside(src, undefined, undefined, onError))} aria-label={t("show.open")} title={t("show.open")}><ExternalLink size={14} /></button>
      </div>
      {problem && <p role="alert" data-show-action-error className="shrink-0 border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-[12px] text-danger">{problem}</p>}
      {changed && (
        <div role="alert" data-code-changed className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-inset px-3 py-1.5 text-[12px] text-ink">
          <span className="mr-auto">{t("code.changedOnDisk")}</span>
          <button type="button" className={ROW_BUTTON} onClick={() => loadTheirs(src)}>{changers.length === 1 ? t("code.useTheirs", { nick: changers[0].nick }) : t("code.useNew")}</button>
          <button type="button" className={ROW_BUTTON} onClick={() => keepMine(src)}>{t("code.keepMine")}</button>
        </div>
      )}
      <div className="code-body">
        <div className="code-edit" inert={narrow && files}>
          {text && !ready && <pre>{fileText(src)}</pre>}
          {text && painted && <LazyView><CodeEditor src={src} path={path} onReady={() => setReady(true)} /></LazyView>}
        </div>
        {files && (
          <nav className="code-rail" aria-label={t("code.files")}>
            <AllFiles base={base} worker={worker} workers={workers} active={active && live} color={color} current={path} onOpen={next => {
              setList(false);
              if (next !== path) openMapFile(base, worker, item.threadId, next);
            }} />
          </nav>
        )}
      </div>
    </div>
  );
}
