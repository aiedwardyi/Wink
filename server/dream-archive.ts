// memory/dreamed.md: the lines versions up to 1.0.355 moved out of MEMORY.md, word for word, where recall and sync still reach them.
import { lineMark } from "./note-rest.ts";

export const DREAMED_FILE = "memory/dreamed.md";

const HEADING = /^(## \d{4}-\d{2}-\d{2} \(run ([\w-]+)\))(?:, undone (\d{4}-\d{2}-\d{2}))?(?=\r?$)/gm;

/** Two PCs' archives where a night either one undid has the same heading in both, so their lines join. */
export function shareUndone(a: string, b: string): [string, string] {
  const undone = new Map<string, string>();
  for (const [, , runId, date] of [...a.matchAll(HEADING), ...b.matchAll(HEADING)]) if (date && !(undone.get(runId!)! <= date)) undone.set(runId!, date);
  const mark = (text: string) => text.replace(HEADING, (_row, heading: string, runId: string) => (undone.has(runId) ? `${heading}, undone ${undone.get(runId)}` : heading));
  return [mark(a), mark(b)];
}

const UNKNOWN = "Old heading unknown:";

/** raw with a moved line back at the end of the part it stood in, which the line that stood above it names; a part that is gone or cannot be told puts it last, under its old heading or "## Put back". */
export function putBack(raw: string, { text, mark, above }: { text: string; mark: string; above?: string | null }): string {
  const rows = raw.split("\n");
  let fenced = false;
  let part = -1;
  const parts = rows.map((row, at) => {
    if (/^\s*(?:```|~~~)/.test(row)) fenced = !fenced;
    // a heading or a label (**Name**, Name:, - Name:) starts a part
    else if (!fenced && /^\S/.test(row) && (!/^[-*+]\s+\S/.test(row) || /:\s*$/.test(row))) part = at;
    return part;
  });
  const partsUnder = (each: string) => (each === lineMark(undefined) ? [-1] : [...new Set(parts.filter((_, at) => rows[at]!.trim() && lineMark(rows[at]) === each))]);
  const found = partsUnder(mark);
  const [start] = found.length === 1 ? found : partsUnder(lineMark(UNKNOWN));
  if (start === undefined || (found.length !== 1 && above?.startsWith("#"))) {
    const head = above?.startsWith("#") && !found.length ? above : `## Put back\n${UNKNOWN}`;
    return `${raw}${raw && !raw.endsWith("\n") ? "\n" : ""}${raw ? "\n" : ""}${head}\n${text}\n`;
  }
  let end = parts.lastIndexOf(start) + 1;
  while (end > start + 1 && !rows[end - 1]!.trim()) end -= 1;
  rows.splice(end, 0, text + (rows[0]!.endsWith("\r") && end < rows.length ? "\r" : ""));
  return rows.join("\n");
}
