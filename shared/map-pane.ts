export interface MapFile {
  path: string;
  added: number;
  removed: number;
  binary?: boolean;
  deleted?: boolean;
  ranges?: [number, number][];
  /** Moves when the file or the commit it is compared against does, so a reader re-reads only the diffs that changed. */
  stamp?: string;
}

export interface MapWorker {
  id: string;
  nick: string;
  git: boolean;
  editedAt: number;
  /** Identifies a completed working tree read, even when file times repeat. */
  revision?: string;
  /** Tracks project paths even when the file list only includes the bot's writes. */
  repoRevision?: string;
  path?: string;
  reason?: string;
  files: MapFile[];
  more?: number;
  error?: boolean;
  /** Its folder is still being read for the first time: only the name is known. */
  reading?: boolean;
}

export interface MapSnapshot {
  workers: MapWorker[];
  error?: boolean;
  /** Code just opened and who wrote last is not known yet. */
  reading?: boolean;
  folder?: string;
}

export interface MapDiffLine {
  kind: "add" | "remove" | "context" | "fold";
  text: string;
  line?: number;
  count?: number;
}

export interface MapDiff {
  lines: MapDiffLine[];
  binary?: boolean;
  capped?: boolean;
}

export interface MapRepo {
  name: string;
  paths: string[];
  partial?: boolean;
}
