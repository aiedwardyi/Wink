type File = { id: string; deleted?: boolean };
type Line<F extends File> = { seq: number; at: number; author: { name: string }; files?: F[]; links?: Record<string, F> };
export type PostedFile<F extends File> = F & { at: number; seq: number; sender: string };

/** Each copy once, at the newest line that shares it. */
export function postedFiles<F extends File>(lines: readonly Line<F>[], older: PostedFile<F>[] = []) {
  const files = new Map(older.map(file => [file.id, file]));
  for (const { files: attached, links, at, seq, author } of lines) {
    for (const file of [...attached ?? [], ...Object.values(links ?? {})]) {
      if (!file.deleted && (files.get(file.id)?.seq ?? 0) < seq) files.set(file.id, { ...file, at, seq, sender: author.name });
    }
  }
  return [...files.values()].sort((a, b) => b.at - a.at || b.seq - a.seq);
}
