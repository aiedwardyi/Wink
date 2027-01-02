// What the last update of each AI came to, kept on disk: a window reload or a Wink restart must not turn a
// running or failed update back into a fresh offer, nor a half first install into an AI that is there.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { UPDATE_FAILURES } from "../shared/provider-update.ts";
import { writeFileAtomic } from "./atomic.ts";

const noteSchema = z.object({
  state: z.enum(["updating", "failed", "updated", "installing"]),
  from: z.string().nullable(),
  to: z.string(),
  reason: z.enum(UPDATE_FAILURES).optional(),
  /** A first install that has not answered yet: the program it installs, the name of its own files, when it began, and whether it ended. */
  first: z.object({ cli: z.string(), id: z.string(), at: z.number(), ended: z.boolean().optional() }).optional(),
  /** The copy that answered with the new version, as it was then. */
  copy: z.object({ file: z.string(), mark: z.string() }).optional(),
});
type UpdateNote = z.infer<typeof noteSchema>;

export interface UpdateNotes {
  get(kind: string): UpdateNote | undefined;
  set(kind: string, note: UpdateNote | null): void;
}

const markOf = (file: string) => {
  try {
    const { size, mtimeMs } = statSync(file);
    return `${size}:${mtimeMs}`;
  } catch {
    return null;
  }
};

export function copyNote(file: string | null): UpdateNote["copy"] {
  const mark = file && markOf(file);
  return file && mark ? { file, mark } : undefined;
}

/** False once that copy was removed or replaced, so the version may be offered again. */
export const copyStands = ({ copy }: UpdateNote) => !copy || markOf(copy.file) === copy.mark;

export function updateNotes(dir?: string): UpdateNotes {
  const file = dir && join(dir, "ai-updates.json");
  const notes = new Map<string, UpdateNote>();
  if (file) {
    try {
      const saved = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(file, "utf8")));
      for (const [kind, value] of Object.entries(saved)) {
        const note = noteSchema.safeParse(value).data;
        // Wink stopped during it, and the installer with it.
        if (note) notes.set(kind, note.state === "updating" ? { ...note, state: "failed", reason: "stopped" } : note);
      }
    } catch { /* none saved yet, or unreadable */ }
  }
  return {
    get: (kind) => notes.get(kind),
    set(kind, note) {
      if (note) notes.set(kind, note);
      else if (!notes.delete(kind)) return;
      if (!file || !dir) return;
      try {
        mkdirSync(dir, { recursive: true });
        writeFileAtomic(file, JSON.stringify(Object.fromEntries(notes)), { mode: 0o600 });
      } catch { /* a full drive: this run still knows */ }
    },
  };
}
