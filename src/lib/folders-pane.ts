import type { BinItem, CopyManifest, FolderEntry, FolderListing, FolderSearch, FolderTree } from "../../shared/folders-pane";
import { clientId, request } from "./api-request";

const base = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/folders`;
const post = (botId: string, route: string, body: Record<string, string>) => request(`${base(botId)}/${route}`, { method: "POST", body: JSON.stringify(body) });

export const listFolder = (botId: string, path: string): Promise<FolderListing> => request(`${base(botId)}/list?path=${encodeURIComponent(path)}`);
export const fileSrc = (botId: string, path: string) => `${base(botId)}/raw?path=${encodeURIComponent(path)}`;
export const folderNewsSrc = (botId: string) => `${base(botId)}/live`;
export const searchFolder = (botId: string, q: string, signal: AbortSignal): Promise<FolderSearch> => request(`${base(botId)}/search?q=${encodeURIComponent(q)}`, { signal });
export const folderTree = (botId: string): Promise<FolderTree> => request(`${base(botId)}/tree`);
export const binItems = async (botId: string): Promise<BinItem[]> => (await request(`${base(botId)}/bin`)).items;
export const moveEntry = (botId: string, from: string, to: string): Promise<{ from: string; path: string }> => post(botId, "move", { from, to });
export const renameEntry = (botId: string, path: string, name: string): Promise<{ from: string; path: string }> => post(botId, "rename", { path, name });
export const deleteEntry = (botId: string, path: string): Promise<{ id: string }> => post(botId, "delete", { path });
export const restoreEntry = (botId: string, id: string): Promise<{ path: string }> => post(botId, "restore", { id });

/** One dropped file or folder, read from disk only as the upload streams it. */
export interface Dropped {
  manifest: CopyManifest;
  files: File[];
  /** The folder it was dropped from, when the desktop app can tell. */
  from?: string;
}

export async function copyDropped(botId: string, to: string, { manifest, files }: Dropped): Promise<{ path: string }> {
  const head = new Blob([JSON.stringify(manifest)]);
  return request(`${base(botId)}/copy?path=${encodeURIComponent(to)}&head=${head.size}`, {
    method: "POST",
    body: new Blob([head, ...files]),
    headers: { "content-type": "application/octet-stream", "x-wink-client": clientId() },
  });
}

const fileOf = (entry: FileSystemFileEntry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject));

async function entriesOf(dir: FileSystemDirectoryEntry) {
  const reader = dir.createReader();
  const all: FileSystemEntry[] = [];
  // Each call hands back the next batch, and an empty one at the end.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return all;
    all.push(...batch);
  }
}

/** The first item of a drop. Call it inside the drop event: the browser forgets the items once the event ends. */
export function takeDrop(transfer: DataTransfer): (() => Promise<Dropped | null>) | null {
  const item = [...transfer.items].find((entry) => entry.kind === "file");
  const entry = item?.webkitGetAsEntry();
  const picked = item?.getAsFile();
  if (!entry && !picked) return null;
  const path = picked ? window.ogb?.getPathForFile?.(picked) : undefined;
  const from = path ? path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-2) : undefined;
  return async () => {
    // A drop with no folder entry, as some browsers give for a lone file, is read as that file.
    if (!entry || entry.isFile) {
      const file = picked ?? await fileOf(entry as FileSystemFileEntry);
      return { manifest: { name: entry?.name ?? file.name, dir: false, dirs: [], files: [{ path: "", size: file.size, modified: file.lastModified }] }, files: [file], from };
    }
    if (!entry.isDirectory) return null;
    const dirs: string[] = [];
    const found: { path: string; file: File }[] = [];
    const visit = async (dir: FileSystemDirectoryEntry, at: string) => {
      for (const child of await entriesOf(dir)) {
        const inner = at ? `${at}/${child.name}` : child.name;
        if (child.isDirectory) {
          dirs.push(inner);
          await visit(child as FileSystemDirectoryEntry, inner);
        } else if (child.isFile) found.push({ path: inner, file: await fileOf(child as FileSystemFileEntry) });
      }
    };
    await visit(entry as FileSystemDirectoryEntry, "");
    return { manifest: { name: entry.name, dir: true, dirs, files: found.map(({ path: at, file }) => ({ path: at, size: file.size, modified: file.lastModified })) }, files: found.map(({ file }) => file), from };
  };
}

type SortKey = "name" | "modified" | "size";
export interface Sort { key: SortKey; dir: 1 | -1 }

// Built once: a collator or date format per call costs more than the row it is for.
export const byName = new Intl.Collator("ko", { numeric: true }).compare;
const dates = new Map<string, Intl.DateTimeFormat>();

/** Folders first, as Explorer lists them, then by the picked column. */
export function sorted<T extends FolderEntry>(entries: readonly T[], sort: Sort): T[] {
  const diff = (a: T, b: T) => sort.key === "name" ? byName(a.name, b.name) : sort.key === "modified" ? a.modified - b.modified : (a.size ?? 0) - (b.size ?? 0);
  return [...entries].sort((a, b) => Number(!a.dir) - Number(!b.dir) || sort.dir * diff(a, b) || byName(a.name, b.name));
}

export function sizeText(bytes: number | undefined) {
  if (bytes === undefined) return "";
  const kb = Math.ceil(bytes / 1024);
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
}

export function dateText(ms: number, locale: string) {
  const year = new Date(ms).getFullYear() !== new Date().getFullYear();
  const key = `${locale}:${year}`;
  let format = dates.get(key);
  if (!format) dates.set(key, format = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) }));
  return format.format(ms);
}

const TYPES: Record<string, [label: string, tone?: string]> = {
  pdf: ["PDF"], xls: ["XLS", "xls"], xlsx: ["XLS", "xls"], csv: ["CSV", "xls"], doc: ["DOC", "word"], docx: ["DOC", "word"], hwp: ["HWP", "word"], hwpx: ["HWP", "word"],
  m4a: ["M4A", "wav"], mp3: ["MP3", "wav"], wav: ["WAV", "wav"], aac: ["AAC", "wav"],
};

/** The band a file icon carries, as Explorer's own icons do. */
export function fileType(name: string): { label: string; tone?: string } {
  const ext = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const [label, tone] = TYPES[ext] ?? [ext.slice(0, 4).toUpperCase(), "plain"];
  return { label, tone };
}

export const pathText = (bot: string, path: string) => [bot, ...(path ? path.split("/") : [])].join(" › ");
export const parentOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const joinPath = (folder: string, name: string) => folder ? `${folder}/${name}` : name;
/** Whether `path` is `folder` or inside it. */
export const within = (folder: string, path: string) => !folder || path === folder || path.startsWith(`${folder}/`);
