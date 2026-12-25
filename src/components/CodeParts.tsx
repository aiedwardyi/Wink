import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AlertTriangle, ArrowUpRight, Check, ChevronDown, ChevronRight, GitMerge, GitPullRequest, PanelRight } from "lucide-react";
import type { MapDiff, MapDiffLine, MapFile } from "../../shared/map-pane";
import { mapFlowStages, type MapFlow } from "../../shared/map-flow";
import { request } from "@/lib/api-request";
import { useI18n } from "@/lib/i18n";
import { Kept } from "@/lib/kept";
import { useBackLayer } from "@/lib/use-back-layer";
import { useLineTokens, useMapTokens, type MapTokens } from "@/lib/map-highlight";

const DIFFS_MAX = 300;
// MAP_LINE_LIMIT in server/map-git.ts: each Show more reads this many lines further.
const DIFF_LINES = 500;
const READS_MAX = 4;
const diffs = new Kept<MapDiff>();
const waiting: Array<() => void> = [];
let reading = 0;

export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const folder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

// A few reads at a time keep git from timing out.
async function readDiff(url: string, signal: AbortSignal): Promise<MapDiff> {
  if (reading >= READS_MAX) await new Promise<void>(go => waiting.push(go));
  reading++;
  try {
    if (signal.aborted) throw new Error("aborted");
    return await request(url, { signal });
  } finally {
    reading--;
    waiting.shift()?.();
  }
}

export function Counts({ file }: { file: MapFile }) {
  return (
    <>
      {file.added > 0 && <span className="code-add">+{file.added}</span>}
      {file.removed > 0 && <span className="code-remove">-{file.removed}</span>}
    </>
  );
}

export function Pr({ flow }: { flow: MapFlow | null | undefined }) {
  const { t } = useI18n();
  const pr = flow?.pr;
  if (!flow || !pr || pr.state === "closed") return null;
  const checks = mapFlowStages(flow).find(stage => stage.key === "checks");
  const ci = pr.state === "merged" ? "merged" : !checks?.total ? undefined : checks.fail ? "fail" : checks.pending ? "run" : "pass";
  const Icon = ci === "merged" ? GitMerge : GitPullRequest;
  return (
    <div className="code-pr" data-ci={ci} title={pr.title}>
      <Icon size={14} aria-hidden />
      <span className="code-pr-number">#{pr.number}</span>
      {ci && (
        <span className="code-ci">
          {ci === "pass" ? <Check size={12} aria-hidden /> : ci === "fail" ? <AlertTriangle size={12} aria-hidden /> : ci === "run" && <i />}
          <span>{t(`code.ci.${ci}`, { count: (ci === "fail" ? checks?.fail : checks?.pending) ?? 0 })}</span>
        </span>
      )}
    </div>
  );
}

export function FilesToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="code-toggle hover:bg-raised/50" aria-pressed={on} title={t("code.showFiles")} onClick={() => onChange(!on)}>
      <PanelRight size={15} aria-hidden />
      <span>{t("code.files")}</span>
    </button>
  );
}

const CodeRow = memo(function CodeRow({ line, source }: { line: MapDiffLine; source: MapTokens }) {
  const tokens = useLineTokens(source, line);
  return <div className="map-code-row" data-kind={line.kind}><u>{line.line}</u><b>{line.kind === "add" ? "+" : line.kind === "remove" ? "-" : ""}</b><code>{tokens?.length ? tokens.map((token, i) => token.color ? <span key={i} style={{ color: token.color }}>{token.content}</span> : token.content) : line.text || " "}</code></div>;
});

function useNear(ref: RefObject<HTMLElement | null>, root: RefObject<HTMLElement | null>, first: boolean): boolean {
  const [near, setNear] = useState(first);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (!("IntersectionObserver" in globalThis)) return setNear(true);
    const observer = new IntersectionObserver(entries => setNear(entries[entries.length - 1]!.isIntersecting), { root: root.current, rootMargin: "100% 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, root]);
  return near;
}

const Diff = memo(function Diff({ file, url: first, cacheKey: firstKey, active, root, top }: { file: MapFile; url: string; cacheKey: string; active: boolean; root: RefObject<HTMLElement | null>; top: boolean }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const filled = useRef<{ height: number; first: boolean } | undefined>(undefined);
  // A diff reads only within a screen of the view: a long change list would keep the file in view waiting behind the rest.
  const near = useNear(box, root, top);
  const [more, setMore] = useState(0);
  const url = more ? `${first}&lines=${more}` : first;
  const cacheKey = more ? `${firstKey}\0${more}` : firstKey;
  const [got, setGot] = useState<{ key: string; diff?: MapDiff; failed?: boolean }>(() => ({ key: cacheKey, diff: diffs.get(cacheKey)?.shown }));
  const [tries, setTries] = useState(0);
  const now = got.key === cacheKey ? got : { key: cacheKey, diff: diffs.get(cacheKey)?.shown ?? got.diff };
  const source = useMapTokens(file.path, now.diff);
  // Before the paint: the observer answers only after a long list is laid out, and the top file is on screen whatever it says.
  useLayoutEffect(() => {
    if (!active || !near || file.binary || diffs.has(cacheKey)) return;
    const controller = new AbortController();
    readDiff(url, controller.signal).then(diff => {
      if (controller.signal.aborted) return;
      if (diffs.size >= DIFFS_MAX) diffs.delete(diffs.keys().next().value!);
      diffs.set(cacheKey, diff);
      if (box.current) filled.current = { height: box.current.offsetHeight, first: !shown.current };
      setGot({ key: cacheKey, diff });
    }, () => { if (!controller.signal.aborted) setGot({ key: cacheKey, failed: true }); });
    return () => controller.abort();
  }, [url, cacheKey, file.binary, active, near, tries]);
  const diff = now.diff;
  const shown = useRef(diff);
  // A diff landing above what is being read keeps that in place. The browser does it for one wholly above the view, where it can.
  useLayoutEffect(() => {
    const node = box.current;
    const view = root.current;
    const last = filled.current;
    shown.current = diff;
    filled.current = undefined;
    if (!node || !view || !last) return;
    const top = node.getBoundingClientRect().top - view.getBoundingClientRect().top;
    const end = top + last.height;
    if (top < 0 && (end > 0 ? last.first && end < view.clientHeight : !CSS.supports("overflow-anchor", "auto"))) view.scrollTop += node.offsetHeight - last.height;
  }, [diff, root]);
  // An unread diff holds about the room its rows will take, so the files after it don't count as near.
  const room = diff || now.failed || file.binary ? undefined : { minHeight: `${Math.min(file.added + file.removed, DIFF_LINES) * 1.65}em` };
  return (
    <div ref={box} className="map-code code-diff" style={room}>
      {file.binary || diff?.binary ? <p className="code-empty">{t("code.binary")}</p>
        : now.failed ? <p className="code-empty">{t("code.failed")} <button type="button" className="underline" onClick={() => setTries(tries + 1)}>{t("code.retry")}</button></p>
          : !diff ? <p className="code-empty">{t("code.loading")}</p>
            : diff.lines.map((line, i) => line.kind === "fold" ? <div key={i} className="map-gap">{t("code.unchanged", { count: line.count ?? 0 })}</div> : <CodeRow key={i} line={line} source={source} />)}
      {diff?.capped && (
        <div className="map-gap">
          {t("code.capped")}
          {diff.lines.length >= (more || DIFF_LINES) && <button type="button" className="underline" onClick={() => setMore((more || DIFF_LINES) + DIFF_LINES)}>{t("code.moreLines")}</button>}
        </div>
      )}
    </div>
  );
});

export interface StreamFile { file: MapFile; url: string; cacheKey: string; also?: string }

export function Stream({ files, active, root, onOpen }: { files: readonly StreamFile[]; active: boolean; root: RefObject<HTMLElement | null>; onOpen: (path: string) => void }) {
  const { t } = useI18n();
  const [shut, setShut] = useState<ReadonlySet<string>>(() => new Set());
  const fold = (path: string) => setShut(current => {
    const next = new Set(current);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
  return (
    <>
      {files.map(({ file, url, cacheKey, also }, i) => {
        const open = !shut.has(file.path);
        return (
          <section key={file.path} className="code-stream-file" data-path={file.path}>
            <header className="code-stream-head">
              <button type="button" className="code-file hover:bg-raised/50" aria-expanded={open} title={file.path} onClick={() => fold(file.path)}>
                {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                <span className="code-name">{fileName(file.path)}</span>
                <span className="code-dir">{folder(file.path)}</span>
                {file.deleted && <span className="code-state text-ink-secondary">{t("code.deleted")}</span>}
                {also && <span className="code-clash" title={t("code.clashTitle", { nick: also })}>{t("code.clash", { nick: also })}</span>}
                <Counts file={file} />
              </button>
              {!file.deleted && (
                <button type="button" className="verify-watch-icon" aria-label={t("code.openFile")} title={t("code.openFile")} onClick={() => onOpen(file.path)}>
                  <ArrowUpRight size={14} />
                </button>
              )}
            </header>
            {open && <Diff file={file} url={url} cacheKey={cacheKey} active={active} root={root} top={i === 0} />}
          </section>
        );
      })}
    </>
  );
}

export function usePop() {
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = menu.current;
    if (!at || !box) return;
    const over = box.getBoundingClientRect().right - (window.innerWidth - 8);
    if (over > 0) box.style.left = `${at.left - over}px`;
    box.querySelector<HTMLElement>("button")?.focus();
  }, [at]);
  useBackLayer(Boolean(at), () => {
    setAt(null);
    opener.current?.focus();
  });
  useEffect(() => {
    if (!at) return;
    const away = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !menu.current?.contains(target) && !opener.current?.contains(target)) setAt(null);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setAt(null);
      opener.current?.focus();
    };
    const shut = () => setAt(null);
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", shut);
    window.addEventListener("blur", shut);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", shut);
      window.removeEventListener("blur", shut);
    };
  }, [at]);
  const toggle = () => {
    const box = opener.current?.getBoundingClientRect();
    setAt(at || !box ? null : { left: box.left, top: box.bottom + 6 });
  };
  return { at, opener, menu, toggle, close: () => setAt(null) };
}
