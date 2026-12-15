/** What the Folders tab shows of a bot's project folder. Paths are names joined by "/" under that folder; "" is the folder itself. */
export interface FolderEntry {
  name: string;
  dir: boolean;
  size?: number;
  modified: number;
}

export interface FolderListing {
  entries: FolderEntry[];
  more: boolean;
  /** The Incoming Documents folder, while this bot has one and it is still there. */
  pin: string | null;
  bin: number;
}

export interface FolderFound extends FolderEntry {
  path: string;
}

export interface FolderSearch {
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

export type FolderErrorCode = "bad path" | "outside" | "missing" | "no folder" | "not a folder" | "not a file" | "root" | "invalid" | "exists" | "same" | "inside" | "gone" | "verify" | "busy" | "bad body";

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i;

/** Windows rules for one file or folder name. */
export function validName(name: string): boolean {
  return name.trim() !== "" && name.length <= 255 && !/[<>:"/\\|?*]/.test(name) && ![...name].some((char) => char.charCodeAt(0) < 32)
    && !/[. ]$/.test(name) && !RESERVED.test(name);
}

/** Names Windows takes as the same: any case, and composed Korean equal to decomposed. */
export const sameName = (name: string) => name.normalize("NFC").toLowerCase();
