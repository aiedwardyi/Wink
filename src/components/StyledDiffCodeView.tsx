// Adapted from T3 Code v0.1.16 diffRendering, StyledDiffCodeView and DiffWorkerPoolProvider. MIT, see lab/t3/T3-LICENSE.
import { useMemo, type Ref } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { parseDiffFromFile, parsePatchFiles, type CodeViewItem, type FileDiffMetadata } from "@pierre/diffs";
import { CodeView, WorkerPoolContextProvider, type CodeViewHandle } from "@pierre/diffs/react";
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import type { ProjectDiff, ProjectFile } from "../../shared/map-pane";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";

function buildPatchCacheKey(patch: string) {
  let primary = 0x811c9dc5;
  let secondary = 0x9e3779b9;
  for (let index = 0; index < patch.length; index++) {
    const code = patch.charCodeAt(index);
    primary = Math.imul(primary ^ code, 0x01000193) >>> 0;
    secondary = Math.imul(secondary ^ code, 0x85ebca6b) >>> 0;
  }
  return `diff-panel:${patch.length}:${primary.toString(36)}:${secondary.toString(36)}`;
}

function fileVersion(key: string, collapsed: boolean) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return (hash >>> 0) * 2 + Number(collapsed);
}

export function parseChanges(data?: ProjectDiff) {
  if (!data) return { files: [] };
  const { patch, added } = data;
  try {
    const files = patch ? parsePatchFiles(patch, { cacheKeyPrefix: buildPatchCacheKey(patch) }).flatMap(part => part.files) : [];
    if (patch && !files.length) return { files: [], raw: patch };
    for (const { name, contents } of added) {
      files.push({ ...parseDiffFromFile(null, { name, contents }), cacheKey: buildPatchCacheKey(name + "\0" + contents) });
    }
    return { files };
  } catch {
    return { files: [], raw: patch };
  }
}

const theme = { dark: "pierre-dark", light: "pierre-light" } as const;
const poolOptions = {
  workerFactory: () => new DiffsWorker(),
  poolSize: Math.max(2, Math.min(6, Math.floor((navigator.hardwareConcurrency || 4) / 2))),
  totalASTLRUCacheSize: 240,
};
const highlighterOptions = { theme, preferredHighlighter: "highlights", tokenizeMaxLineLength: 1_000, useTokenTransformer: true } as const;

const surface = `
:host {
  --diffs-bg-override: var(--color-panel);
  --diffs-font-family: var(--font-mono);
  --diffs-font-size: 12px;
}
[data-diff-type="split"][data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
}
[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 4;
  background-color: var(--color-raised) !important;
  color: var(--color-ink);
  font-family: var(--font-sans) !important;
  font-size: 12px !important;
  height: 32px !important;
  min-height: 32px !important;
  padding-block: 0 !important;
  padding-inline: 8px 12px !important;
}
`;

interface Props {
  viewerRef: Ref<CodeViewHandle<undefined, undefined>>;
  files: FileDiffMetadata[];
  preview?: ProjectFile;
  collapsed: ReadonlySet<string>;
  onToggle: (name: string) => void;
  split: boolean;
  wrap: boolean;
}

export function StyledDiffCodeView({ viewerRef, files, preview, collapsed, onToggle, split, wrap }: Props) {
  const themeType = LIGHT_SKIN_IDS.has(useSkin()) ? "light" : "dark";
  const items = useMemo<CodeViewItem<undefined>[]>(() => {
    if (preview) {
      const { name, contents } = preview;
      const cacheKey = buildPatchCacheKey(name + "\0" + contents);
      return [{ id: name, type: "file", file: { name, contents, cacheKey }, version: fileVersion(cacheKey, false) }];
    }
    return files.map(fileDiff => ({
      id: fileDiff.name, type: "diff", fileDiff, collapsed: collapsed.has(fileDiff.name),
      version: fileVersion(fileDiff.cacheKey ?? fileDiff.name, collapsed.has(fileDiff.name)),
    }));
  }, [files, preview, collapsed]);

  return (
    <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
      <CodeView ref={viewerRef} items={items} className="min-h-0 flex-1 overflow-auto"
        renderHeaderPrefix={preview ? undefined : item => (
          <button type="button" className="project-fold" aria-label={item.id} aria-expanded={!item.collapsed} onClick={() => onToggle(item.id)}>
            {item.collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
          </button>
        )}
        options={{
          diffStyle: split ? "split" : "unified",
          lineDiffType: "none",
          overflow: wrap ? "wrap" : "scroll",
          theme, themeType, preferredHighlighter: "highlights",
          stickyHeaders: true,
          unsafeCSS: surface,
          itemMetrics: { diffHeaderHeight: 32, hunkSeparatorHeight: 24, spacing: 0, paddingTop: 0, paddingBottom: 8 },
          layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
        }}
      />
    </WorkerPoolContextProvider>
  );
}
