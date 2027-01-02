// Revoked labels (design section 4): one label per line, `#` comments.
// Reloaded on SIGHUP and when the file's mtime changes.
// The guest links switched off by hand read the same way, "<name> <first two characters of the code>" per line.

import { readFile, stat } from "node:fs/promises";
import { LINK_CODE_RE, LINK_TAG_RE } from "../../shared/link-name.ts";
import { LABEL_RE } from "../../shared/relay-protocol.ts";
import { silentLogger, type Logger } from "./log.ts";

const MAX_BYTES = 4 * 1024 * 1024;

const readLabel = (line: string) => (LABEL_RE.test(line) ? line : null);

/** Takes the whole code too, as it stands in a reported link. */
export function readLinkOff(line: string): string | null {
  const [name, code, more] = line.split(/\s+/);
  return name && code && !more && (LINK_TAG_RE.test(code) || LINK_CODE_RE.test(code)) ? `${name} ${code.slice(0, 2)}` : null;
}

export class RevocationList {
  private labels = new Set<string>();
  private mtimeMs = -1;
  private readonly path: string | undefined;

  constructor(path: string | undefined, private readonly log: Logger = silentLogger, private readonly readLine: (line: string) => string | null = readLabel) {
    this.path = path;
  }

  has(label: string): boolean {
    return this.labels.has(label);
  }

  get size(): number {
    return this.labels.size;
  }

  /** The startup read: a configured file that cannot be read throws, so a restart never serves an empty list. */
  async load(): Promise<void> {
    await this.read(true, true);
  }

  /** Reload failures retain the last good list. */
  reload(force = false): Promise<string[]> {
    return this.read(force, false);
  }

  private async read(force: boolean, required: boolean): Promise<string[]> {
    if (!this.path) return [];
    let text: string;
    let mtimeMs: number;
    try {
      const info = await stat(this.path);
      if (!force && info.mtimeMs === this.mtimeMs) return [];
      if (info.size > MAX_BYTES) throw new Error("revocation file is too large");
      mtimeMs = info.mtimeMs;
      text = await readFile(this.path, "utf8");
    } catch (error) {
      // SAFETY: fs rejects with Node errno errors.
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (required) throw new Error(missing ? "revocation file is missing" : "revocation file cannot be read");
      this.log.log("revocation-reload-failed", { reason: missing ? "missing" : "read-failed" });
      this.mtimeMs = -1;
      return [];
    }
    const next = new Set<string>();
    for (const raw of text.split("\n")) {
      const entry = this.readLine(raw.replace(/#.*/, "").trim().toLowerCase());
      if (entry) next.add(entry);
    }
    const added = [...next].filter((label) => !this.labels.has(label));
    this.labels = next;
    this.mtimeMs = mtimeMs;
    return added;
  }
}
