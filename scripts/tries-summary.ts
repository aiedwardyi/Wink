// Tries summary, read-only: for each bot's tries under <data folder>/verify-tries, its HIT / MISS / NO-READING counts,
// first-try success and the checks it missed more than once, as JSON, counting the problems cut from the file too. Writes nothing.
// Finished steps of a group's plan, under <data folder>/step-tries, are counted apart as "steps", since a step is not a check.
// node scripts/tries-summary.ts <data folder>
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { readTriesFile, triesSummary } from "../server/tries-read.ts";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: node scripts/tries-summary.ts <data folder>");
const folder = join(dir, "verify-tries"), stepFolder = join(dir, "step-tries");
type Summary = ReturnType<typeof triesSummary>;
const out: Record<string, Summary & { steps?: Pick<Summary, "tries" | "hit" | "miss" | "noReading"> }> = {};
const files = (from: string) => readdirSync(from).filter(each => each.endsWith(".ndjson"));
const summary = async (path: string) => {
  const { rows, totals } = await readTriesFile(path);
  return triesSummary(rows, totals);
};
const stepFiles = existsSync(stepFolder) ? files(stepFolder) : [];
for (const name of [...new Set([...stepFiles.length && !existsSync(folder) ? [] : files(folder), ...stepFiles])].sort()) {
  const bot: (typeof out)[string] = await summary(join(folder, name)), { tries, hit, miss, noReading } = await summary(join(stepFolder, name));
  if (tries) bot.steps = { tries, hit, miss, noReading };
  out[name.slice(0, -".ndjson".length)] = bot;
}
console.log(JSON.stringify(out, null, 2));
