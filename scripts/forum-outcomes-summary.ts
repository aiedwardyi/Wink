// Read-only summary of Forum recall outcomes from forum-outcomes.ndjson.
// Usage: node scripts/forum-outcomes-summary.ts [dataDir-or-ndjson-path] [--days N] [--top N] [--json]
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { BOARD_DIR } from "../server/board.ts";
import { FORUM_OUTCOMES_FILE, readForumOutcomeRows, summarizeForumOutcomes } from "../server/forum-use.ts";

const VALUE_FLAGS = new Set(["--days", "--top"]);
const args = process.argv.slice(2);
const flagValue = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
let positional: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (VALUE_FLAGS.has(arg)) {
    i++;
    continue;
  }
  if (arg.startsWith("--")) continue;
  positional = arg;
  break;
}
const defaultDir = process.env.OMB_DATA_DIR || join(homedir(), ".orbit");
const target = positional || join(defaultDir, FORUM_OUTCOMES_FILE);
const daysRaw = flagValue("days");
const topRaw = flagValue("top");
const asJson = args.includes("--json");

const sinceMs = daysRaw ? Date.now() - Number(daysRaw) * 86_400_000 : 0;
const top = topRaw ? Math.max(1, Math.floor(Number(topRaw))) : 10;

const baseDir = (() => {
  try {
    return statSync(target).isDirectory() ? target : dirname(target);
  } catch {
    return target.endsWith(".ndjson") ? dirname(target) : target;
  }
})();

const rows = readForumOutcomeRows(target);
const titles = new Map<string, string>();
const postTitleSchema = z.object({ title: z.string().trim().min(1) });
const boardDir = join(baseDir, BOARD_DIR);
if (existsSync(boardDir)) {
  const ids = new Set(rows.flatMap((row) => row.postIds));
  for (const id of ids) {
    const postPath = join(boardDir, `${id}.json`);
    if (!existsSync(postPath)) continue;
    try {
      const parsed = postTitleSchema.safeParse(JSON.parse(readFileSync(postPath, "utf8")));
      if (parsed.success) titles.set(id, parsed.data.title);
    } catch {
      // skip unreadable post file
    }
  }
}

const summary = summarizeForumOutcomes(rows, { sinceMs, top, titles });

if (asJson) {
  console.log(JSON.stringify({ file: target, ...summary }, null, 2));
} else {
  const resolved = summary.helped + summary.missed;
  const pct = (part: number) => (resolved ? ` (${Math.round((part / resolved) * 100)}%)` : "");
  console.log(`Forum Outcomes (${target})`);
  console.log(`Recalls: ${summary.recalls}`);
  console.log(`Helped: ${summary.helped}${pct(summary.helped)}`);
  console.log(`Missed: ${summary.missed}${pct(summary.missed)}`);
  if (summary.expired) console.log(`Expired: ${summary.expired}`);
  console.log(`Pending: ${summary.pending}`);
  const unmatchedTotal = summary.unmatched.helped + summary.unmatched.missed + summary.unmatched.expired;
  if (unmatchedTotal) {
    console.log(
      `Unmatched: helped=${summary.unmatched.helped} missed=${summary.unmatched.missed} expired=${summary.unmatched.expired}`,
    );
  }
  if (summary.topPosts.length) {
    console.log("Top posts:");
    for (const post of summary.topPosts) {
      const label = post.title ? ` — ${post.title}` : "";
      console.log(`  ${post.postId} helped=${post.helped} missed=${post.missed} recalls=${post.recalls}${label}`);
    }
  } else {
    console.log("Top posts: none");
  }
}
