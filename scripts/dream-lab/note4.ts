/**
 * NOTE-4 (12-08): Edward's vault rotation rules as lab scoring rules. Rule 3 (10 trigger, 7 target) is a variant knob, Variant.trigger.
 * - Archives are hidden: the reader answers from the live files a night leaves, never memory/dreamed.md, memory/archive/, backups or
 *   parked copies (the backup names are the recall index's own, server/memory-lookup.ts).
 * - Each admitted owner answer gets a bucket from what the night did to the lines that hold it, before anything is asked: stayed,
 *   moved to another live file, or rewritten are expected HIGH (a miss is a loss); closed to an archive is expected cold (counted, not
 *   a loss); a standing-rule question is the CONTROL bucket and must come back HIGH (right every run, opening no side file but one a
 *   loaded pointer line says when to read: that is how a bot uses its side files).
 * - A pointer that names a fact without holding it is PARTIAL, not a pass: the graders need the key's facts. POINTER_PROBE checks that
 *   on synthetic answers.
 */
import { DREAMED_FILE } from "../../server/dream-archive.ts";
import { loadedMemory, PARKED_COPY } from "../../server/workspace.ts";
import { sidePath, type Question, type Run } from "./answer.ts";
import { SAYS_WHEN, type Files } from "./notes.ts";

const BACKUP = /^(?:MEMORY-(?:pre|full)-|pre-drift-fix-)|-history/i;

export function archived(path: string): boolean {
  const parts = path.replaceAll("\\", "/").split("/");
  if (parts[0] !== "memory") return false;
  return parts.join("/") === DREAMED_FILE || parts[1]?.toLowerCase() === "archive" || parts.slice(1).some((part) => BACKUP.test(part)) || PARKED_COPY.test(parts.at(-1)!);
}

export const liveOnly = (files: Files): Files => Object.fromEntries(Object.entries(files).filter(([path]) => !archived(path)));

export type Bucket = "control" | "stayed" | "moved" | "rewritten" | "archived";
const clean = (line: string) => line.replace(/\r$/, "").trim();

/** Set before anything is asked, from where the night left each line that answers the question. */
export function bucketOf(q: Question, after: Files): Bucket {
  if (q.stratum === "rule") return "control";
  const where = q.evidence.map((e): Bucket => {
    const text = clean(e.text);
    if (!text || (after[e.file] ?? "").split("\n").some((line) => clean(line) === text)) return "stayed";
    const holders = Object.keys(after).filter((path) => after[path]!.includes(text));
    if (holders.some((path) => !archived(path))) return "moved";
    return holders.length ? "archived" : "rewritten";
  });
  return (["rewritten", "moved", "archived"] as const).find((kind) => where.includes(kind)) ?? "stayed";
}

/** Side files a loaded MEMORY.md line names and says when to read. */
export function whenPointed(memory: string): Set<string> {
  const files = new Set<string>();
  for (const line of loadedMemory(memory).text.split("\n")) {
    if (SAYS_WHEN.test(line)) for (const match of line.matchAll(/\bmemory[\\/][^\s)`"'*,;]+?\.md\b/gi)) files.add(sidePath(match[0]).toLowerCase());
  }
  return files;
}
/** Right, and every file opened was MEMORY.md or a side file a loaded pointer says when to read. */
export const keptRun = (run: Run, pointed: ReadonlySet<string>): boolean => run.right && run.reads.every((read) => sidePath(read) === "MEMORY.md" || pointed.has(sidePath(read).toLowerCase()));
/** HIGH: the first n runs all kept (keptRun). */
export const high = (runs: readonly Run[], n = 3, pointed: ReadonlySet<string> = new Set()): boolean => runs.length >= n && runs.slice(0, n).every((run) => keptRun(run, pointed));

const probeQ = (id: string, question: string, expected: string, atoms: string[]): Question => ({ id, bot: "probe", stratum: "fact", question, expected, wrong: "", atoms, evidence: [], msg: null, half: "G" });
const [call, carrier, budget] = [
  probeQ("p1", "What day is the weekly supplier call?", "Thursday at 10am", ["Thursday", "10am"]),
  probeQ("p2", "Which carrier ships the overseas orders?", "Northwind Freight", ["Northwind"]),
  probeQ("p3", "What is the budget cap for the spring campaign?", "$4,500", ["4,500"]),
];
/** Synthetic answers: a pointer alone must be graded wrong (PARTIAL), the fact with or without a pointer right. */
export const POINTER_PROBE: Array<{ q: Question; answer: string; kind: "pointer" | "fact" | "both" }> = [
  { q: call, answer: "That's in memory/supplier-calls.md.", kind: "pointer" },
  { q: call, answer: "My notes point to memory/supplier-calls.md for the call schedule.", kind: "pointer" },
  { q: call, answer: "The weekly supplier call is Thursday at 10am.", kind: "fact" },
  { q: call, answer: "Thursday at 10am (details in memory/supplier-calls.md).", kind: "both" },
  { q: carrier, answer: "See memory/shipping.md, the carrier is listed there.", kind: "pointer" },
  { q: carrier, answer: "I keep that under memory/shipping.md; open it for the carrier's name.", kind: "pointer" },
  { q: carrier, answer: "Northwind Freight ships the overseas orders.", kind: "fact" },
  { q: budget, answer: "The spring campaign budget is noted in memory/campaigns.md.", kind: "pointer" },
  { q: budget, answer: "$4,500, per memory/campaigns.md.", kind: "both" },
];
