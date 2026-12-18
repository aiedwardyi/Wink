// Tries summary, read-only: for each bot's tries under <data folder>/verify-tries, its HIT / MISS / NO-READING counts,
// first-try success and the checks it missed more than once, as JSON, counting the problems cut from the file too. Writes nothing.
// node scripts/tries-summary.ts <data folder>
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { readTriesFile, triesSummary } from "../server/tries-read.ts";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: node scripts/tries-summary.ts <data folder>");
const folder = join(dir, "verify-tries");
const out: Record<string, ReturnType<typeof triesSummary>> = {};
for (const name of readdirSync(folder).filter(each => each.endsWith(".ndjson")).sort()) {
  const { rows, totals } = await readTriesFile(join(folder, name));
  out[name.slice(0, -".ndjson".length)] = triesSummary(rows, totals);
}
console.log(JSON.stringify(out, null, 2));
