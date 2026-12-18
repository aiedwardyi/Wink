import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { newerRelease } from "../shared/release-order.ts";
import { writeFileAtomic } from "./atomic.ts";

const FILE = "whats-new.json";

/** "1.0.246-dev.3" -> "1.0.246", so dev builds share their release's notes. */
export function releaseOf(version: string): string | null {
  return /^(\d+\.\d+\.\d+)/.exec(version)?.[1] ?? null;
}

// anchor: the message an unclosed card sits after, so a restart keeps its spot.
// themes: the animated themes whose one-time row already showed.
const savedSchema = z.object({
  seen: z.string().optional(),
  firstStart: z.number().int().positive().optional().catch(undefined),
  anchor: z.object({ release: z.string(), id: z.string() }).optional().catch(undefined),
  themes: z.array(z.string()).optional().catch(undefined),
});
type Saved = z.infer<typeof savedSchema>;

function readSaved(dataDir: string): Saved | null {
  try {
    const parsed = savedSchema.safeParse(JSON.parse(readFileSync(join(dataDir, FILE), "utf8")));
    return parsed.success ? parsed.data : {};
  } catch (error) {
    // A locked record may still hold release and theme history. Leave it alone at startup.
    if (error instanceof Error && "code" in error && error.code !== "ENOENT") return null;
    return {};
  }
}

function writeSaved(dataDir: string, saved: Saved): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(join(dataDir, FILE), JSON.stringify(saved, null, 2));
}

/** Must run before the store loads: a fresh install is told apart by having no bots.json yet. */
export function openWhatsNew(dataDir: string, version: string, startedAt?: number) {
  const release = releaseOf(version);
  let saved = readSaved(dataDir);
  let { seen, anchor, themes } = saved ?? {};
  const noBots = seen === undefined && !existsSync(join(dataDir, "bots.json"));
  // Capture before either store creates files. A restored database or an unreadable release record is not a new profile.
  const fresh = saved !== null && noBots && ![FILE, "messages.db", "profile-sync.json"].some(name => existsSync(join(dataDir, name)));
  // Save the install time in the same atomic write that consumes the fresh
  // profile signal. An interrupted launch may never reach the history scan.
  let firstStart = fresh ? startedAt : saved?.firstStart;
  const save = (next: Saved) => writeSaved(dataDir, { ...next, firstStart });
  if (noBots && (release || (fresh && firstStart))) {
    seen = release ?? undefined;
    try {
      if (saved) save({ seen, themes });
    } catch (error) {
      // The next normal save includes the first release even if this write failed.
      const code = error instanceof Error && "code" in error ? error.code : "unknown error";
      console.warn(`Could not save the first release in ${FILE}: ${code}`);
    }
  }
  // Don't start an atomic replacement until we know what was in the locked file.
  function recoverHistory(): boolean {
    if (saved !== null) return true;
    saved = readSaved(dataDir);
    if (!saved) return false;
    if (saved.seen && (!seen || newerRelease(saved.seen, seen))) seen = saved.seen;
    firstStart = saved.firstStart;
    anchor = saved.anchor;
    themes = saved.themes;
    return true;
  }
  // The client holds the notes and names the one it showed, so a stale client's older card can't use up a newer one.
  const showable = (shown: unknown): shown is string =>
    Boolean(release) && typeof shown === "string" && releaseOf(shown) === shown && !newerRelease(shown, release!) &&
    recoverHistory() && (seen === undefined || newerRelease(shown, seen));
  return {
    fresh,
    firstStart: firstStart ?? null,
    // No record on an install that already has bots means it ran a build from before this file.
    pending: () => (release && (seen === undefined || newerRelease(release, seen)) ? { release, seen: seen ?? null, anchor } : null),
    markSeen: (shown: unknown) => {
      if (!showable(shown)) return;
      if (anchor && !newerRelease(anchor.release, shown)) anchor = undefined;
      save({ seen: (seen = shown), anchor, themes });
    },
    place: (shown: unknown, id: unknown) => {
      if (!showable(shown) || typeof id !== "string" || !id) return;
      save({ seen, anchor: (anchor = { release: shown, id }), themes });
    },
    themes: () => themes ?? [],
    markTheme: (theme: unknown) => {
      if (typeof theme !== "string" || !/^[a-z-]{1,40}$/.test(theme) || themes?.includes(theme)) return;
      if (!recoverHistory()) return;
      const next = themes?.includes(theme) ? themes : [...(themes ?? []), theme];
      save({ seen, anchor, themes: next });
      themes = next;
    },
  };
}
