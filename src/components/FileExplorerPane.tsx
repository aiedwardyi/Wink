// Adapted from T3 Code v0.1.16 FileExplorerPane, DiffFileTree and pierre-tree-theme. MIT, see lab/t3/T3-LICENSE.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { GitStatusEntry } from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import type { MapRepo } from "../../shared/map-pane";
import { request } from "@/lib/api-request";
import { useI18n } from "@/lib/i18n";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { Segmented } from "./Segmented";

const treeStyle = `
  :host {
    --trees-bg-override: transparent;
    --trees-fg-override: var(--color-ink);
    --trees-fg-muted-override: var(--color-ink-secondary);
    --trees-selected-bg-override: color-mix(in srgb, currentColor 12%, transparent);
    --trees-hover-bg-override: color-mix(in srgb, currentColor 7%, transparent);
    --trees-border-color-override: color-mix(in srgb, currentColor 14%, transparent);
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 0.75rem;
  }
  [data-truncate-content='visible'] { overflow: hidden; text-overflow: ellipsis; }
  [data-truncate-marker] { display: none; }
`;

function DiffFileTree({ paths, status, changed, onSelect }: {
  paths: string[];
  status: GitStatusEntry[];
  changed: boolean;
  onSelect: (path: string) => void;
}) {
  const { t } = useI18n();
  const colorScheme = LIGHT_SKIN_IDS.has(useSkin()) ? "light" : "dark";
  const pick = useRef(onSelect);
  pick.current = onSelect;
  const { model } = useFileTree({
    density: "compact",
    flattenEmptyDirectories: true,
    initialExpansion: changed ? "open" : "closed",
    paths: [],
    unsafeCSS: treeStyle,
    onSelectionChange(selected) {
      const path = selected.at(-1);
      if (path && !path.endsWith("/")) pick.current(path);
    },
  });
  useLayoutEffect(() => { model.resetPaths(paths); }, [model, paths]);
  useLayoutEffect(() => { model.setGitStatus(status); }, [model, status]);
  return <FileTree model={model} aria-label={t("code.files")} className="min-h-0 flex-1 overflow-hidden" style={{ colorScheme }}
    onClickCapture={event => {
      // The tree emits no change for a click on its one selected file.
      const selected = model.getSelectedPaths();
      const path = selected.length === 1 ? selected[0] : undefined;
      if (path && !path.endsWith("/") && event.nativeEvent.composedPath().some(node => node instanceof HTMLElement && node.dataset.itemPath === path)) onSelect(path);
    }} />;
}

const MIN_WIDTH = 160;
const MAX_WIDTH = 560;
const FILE_CONTENT_MIN_WIDTH = 256;
const WIDTH_KEY = "wink.diff-file-tree-width";

interface Props {
  base: string;
  active: boolean;
  refresh: number;
  changes: FileDiffMetadata[];
  onSelect: (path: string, changed: boolean) => void;
  onClose: () => void;
}

export function FileExplorerPane({ base, active, refresh, changes, onSelect, onClose }: Props) {
  const { t } = useI18n();
  const [view, setView] = useState<"changed" | "all">(changes.length ? "changed" : "all");
  const [listing, setListing] = useState<MapRepo | null>();
  const [retry, setRetry] = useState(0);
  const [saved, setSaved] = useState(() => {
    try { return Number(localStorage.getItem(WIDTH_KEY)) || undefined; } catch { return undefined; }
  });
  const host = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  useLayoutEffect(() => {
    const row = host.current?.parentElement;
    if (!row) return;
    const measure = () => setRowWidth(row.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  const overlay = rowWidth < MIN_WIDTH + FILE_CONTENT_MIN_WIDTH;
  const maxWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, rowWidth - FILE_CONTENT_MIN_WIDTH));
  const clamp = (px: number) => Math.max(MIN_WIDTH, Math.min(maxWidth, px));
  const width = clamp(saved ?? Math.min(256, rowWidth * 0.4));
  const commit = (px: number) => {
    setSaved(clamp(px));
    try { localStorage.setItem(WIDTH_KEY, String(clamp(px))); } catch { /* session only */ }
  };

  const changed = view === "changed";
  useEffect(() => {
    if (changed || !active) return;
    const controller = new AbortController();
    request(base + "&files=1", { signal: controller.signal }).then(
      (data: MapRepo) => { if (!controller.signal.aborted) setListing(data); },
      () => { if (!controller.signal.aborted) setListing(null); },
    );
    return () => controller.abort();
  }, [base, changed, active, refresh, retry]);
  const status = useMemo<GitStatusEntry[]>(() => changes.map(file => ({
    path: file.name, status: file.type === "new" ? "added" : file.type === "deleted" ? "deleted" : "modified",
  })), [changes]);
  const paths = useMemo(() => changed ? status.map(entry => entry.path) : listing?.paths, [changed, status, listing]);

  return (
    <aside ref={host} className="project-files" data-overlay={overlay || undefined} aria-label={t("code.files")}
      style={{ width: overlay ? "100%" : width }}>
      {!overlay && <div className="project-grip" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t("code.resizeFiles")}
        aria-valuenow={Math.round(width)} aria-valuemin={MIN_WIDTH} aria-valuemax={maxWidth}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, width };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start && host.current) host.current.style.width = clamp(start.width + start.x - event.clientX) + "px";
        }}
        onPointerUp={event => {
          const start = drag.current;
          if (start) commit(start.width + start.x - event.clientX);
          drag.current = null;
        }}
        onLostPointerCapture={() => {
          if (drag.current && host.current) host.current.style.width = width + "px";
          drag.current = null;
        }}
        onKeyDown={event => {
          const next = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: MIN_WIDTH, End: maxWidth }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          commit(next);
        }} />}
      <Segmented label={t("code.view")} value={view} options={[{ id: "changed", label: t("code.changed") }, { id: "all", label: t("code.allFiles") }]} onChange={setView} />
      {!paths ? <p className="project-note">{listing === null ? <button type="button" onClick={() => setRetry(retry + 1)}>{t("code.retry")}</button> : t("show.loading")}</p>
        : !paths.length ? <p className="project-note">{t(changed ? "code.noChanges" : "chat.folder.empty")}</p>
        : <DiffFileTree key={view} paths={paths} status={status} changed={changed} onSelect={path => {
          onSelect(path, changed);
          if (overlay) onClose();
        }} />}
      {!changed && listing?.partial && <p className="project-note">{t("code.partial")}</p>}
    </aside>
  );
}
