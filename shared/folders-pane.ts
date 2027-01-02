/** What the Folders tab shows of a bot's project folder. Paths are names joined by "/" under that folder; "" is the folder itself. */
export interface FolderEntry {
  name: string;
  dir: boolean;
  size?: number;
  modified: number;
}

export interface FolderListing {
  platform: string;
  entries: FolderEntry[];
  more: boolean;
  /** The Incoming Documents folder, while this bot has one and it is still there. */
  pin: string | null;
  bin: number;
}

/** What changed under the folder: folders whose names changed, and entries that only changed themselves. */
export interface FolderNews {
  folders: string[];
  rows: { folder: string; entry: FolderEntry }[];
}

export interface FolderFound extends FolderEntry {
  path: string;
}

export interface FolderSearch {
  platform: string;
  results: FolderFound[];
  more: boolean;
}

export interface FolderTree {
  folders: string[];
  more: boolean;
}

export interface BinItem {
  id: string;
  path: string;
  size: number;
  modified: number;
  deleted: number;
  /** Its folder is no longer there, so it cannot go back yet. */
  gone: boolean;
}

/** What a drop sends ahead of the bytes: each file follows in this order, exactly its size long. */
export interface CopyManifest {
  name: string;
  dir: boolean;
  dirs: string[];
  files: { path: string; size: number; modified: number }[];
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i;

export function validName(name: string, platform: string): boolean {
  if (platform !== "win32") return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0") && name.length <= 255;
  return name.trim() !== "" && name.length <= 255 && !/[<>:"/\\|?*]/.test(name) && ![...name].some((char) => char.charCodeAt(0) < 32)
    && !/[. ]$/.test(name) && !RESERVED.test(name);
}

/** Names Windows takes as the same: any case, and composed Korean equal to decomposed. */
export const sameName = (name: string) => name.normalize("NFC").toLowerCase();
