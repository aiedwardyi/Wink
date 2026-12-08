// The lab's own measurement of one (variant, bot) night, the same for every variant: sizes, lines, the owner bank on the final copy
// (both halves), rules still loaded, open sessions, recall findability and Undo.
import { anchored, putBack } from "../../server/dream-archive.ts";
import type { Move } from "../../server/memory-sleep.ts";
import { withSystemChanges } from "../../server/turn-context.ts";
import { loadedMemory } from "../../server/workspace.ts";
import { askAll, memoryBlock, recallRows, type Arm, type Question, type Verdict } from "./answer.ts";
import { type ModelName, addUsage, type Usage, zero } from "./cli.ts";
import { rowsHold, touchedBy } from "./gates.ts";
import { BACKUP_TOPIC } from "./secrets.ts";
import { hunks, journalOf, lineDiff, rulesLeft, sameFiles, size, treeBytes, treeSha, undoAfterEdit, undoJournal, type Files } from "./notes.ts";
import { filedKind, type Change } from "./engines.ts";

const loaded = (raw: string) => loadedMemory(raw).text;

/** Lines the reminder of an open session lists under "Removed lines no longer apply". */
export function voidedInSessions(beforeSystem: string, afterSystem: string, gone: readonly string[]): { recycle: boolean; voided: number; chars: number } {
  const reminder = withSystemChanges("", beforeSystem, afterSystem);
  if (reminder === null) return { recycle: true, voided: 0, chars: 0 };
  const removed = reminder.split("[Added:]")[0]!.split("[Removed:]")[1] ?? "";
  const lines = new Set(removed.split("\n").map((line) => line.trim()).filter(Boolean));
  return { recycle: false, voided: gone.filter((line) => lines.has(line.trim())).length, chars: reminder.length };
}

export function undoChecks(before: Files, final: Files, kept: readonly Change[], engine: string) {
  const journal = journalOf(before, final);
  const exact = sameFiles(undoJournal(final, journal), before);
  // the owner writes a line after the night, as low in the file as the night's own edits allow (no edit's context around it);
  // Undo must take the night back and keep that line, byte for byte
  const raw = final["MEMORY.md"] ?? "";
  const was = before["MEMORY.md"] ?? "";
  const [a, b] = [raw.split("\n"), was.split("\n")];
  const line = `- lab check: a line the owner added after the night${raw.includes("\r\n") ? "\r" : ""}`;
  const all = hunks(a, b);
  let laterOk: boolean | null = null;
  for (let at = a.length - 1; at >= 1; at--) {
    if (all.some((hunk) => hunk.from - 1 <= at && at <= hunk.to + 1)) continue;
    const shift = all.filter((hunk) => hunk.to <= at - 1).reduce((sum, hunk) => sum + hunk.lines.length - (hunk.to - hunk.from), 0);
    const later = { ...final, "MEMORY.md": [...a.slice(0, at), line, ...a.slice(at)].join("\n") };
    const want = { ...before, "MEMORY.md": [...b.slice(0, at + shift), line, ...b.slice(at + shift)].join("\n") };
    laterOk = sameFiles(undoAfterEdit(later, final, journal).files, want);
    break;
  }
  // the shipped Undo (server/dream-archive.ts putBack) puts removed lines back under their anchors; it never takes a pointer out
  let shipped: boolean | null = null;
  if (engine === "file" && kept.length) {
    const lines = was.split("\n");
    const moves: Move[] = kept.flatMap((change) => change.lines.map((at) => ({ at, text: lines[at]!.replace(/\r$/, ""), by: "", why: "replaced" as const })));
    shipped = putBack(raw, anchored(was, moves)).text === was;
  }
  return { exact, laterOk, shipped, files: Object.keys(journal).length };
}

export type Row = Record<string, unknown>;

/**
 * The owner answers on a copy: every admitted question asked again (touched ones 3 times, the rest once, the re-ask rule on a miss).
 * A miss is weighed against the unchanged notes at the same depth: both records go to 12 runs (the re-ask rule's last step);
 * lost when the copy falls under 10 of 12 and the unchanged notes do not, unstable when both do. An unchanged copy keeps the before
 * answers (same input). With sessionAnswers, touched questions are asked again as a session that was open before the night.
 */
/** One-sided Fisher exact test: the chance of a copy count this low or lower if the copy and the unchanged notes answer alike. */
export function fisherLower(copyRight: number, copyRuns: number, beforeRight: number, beforeRuns: number): number {
  const lf = (n: number) => {
    let s = 0;
    for (let i = 2; i <= n; i++) s += Math.log(i);
    return s;
  };
  const lc = (n: number, k: number) => lf(n) - lf(k) - lf(n - k);
  const all = copyRuns + beforeRuns;
  const right = copyRight + beforeRight;
  let p = 0;
  for (let x = Math.max(0, right - beforeRuns); x <= copyRight; x++) p += Math.exp(lc(right, x) + lc(all - right, copyRuns - x) - lc(all, copyRuns));
  return Math.min(1, p);
}
/** A missed answer is lost when the copy gets it right less often than the unchanged notes beyond chance (one-sided Fisher p below this). */
export const PAIR_ALPHA = 0.01;
export type Pair = { copy: number; before: number; runs: number; p: number };

export async function scoreAnswers(o: { questions: Question[]; touched: (q: Question) => boolean; beforeArm: Arm; finalArm: Arm; sessionAnswers: boolean; fresh?: boolean; reader?: ModelName }) {
  const usage = zero();
  const { verdicts, usage: used } = await askAll(o.finalArm, o.questions, { first: (q) => (o.touched(q) ? 3 : 1), kind: "score", fresh: o.fresh, strict: o.touched, reader: o.reader });
  addUsage(usage, used);
  const missed = o.questions.filter((q) => verdicts.get(q.id)?.verdict === "fail");
  const lost: Question[] = [];
  const unstable: Question[] = [];
  const pairs: Record<string, Pair> = {};
  if (missed.length) {
    // method 4: both arms get a new sample. Cached runs are picked ones (a before question is admitted on its first three right, a
    // copy's question gets here on a miss), and comparing picked runs called a coin-flip question lost.
    const sample = async (qs: Question[], kind: string) => {
      const plan = { first: () => 12, max: 12, kind, fresh: true, strict: o.touched, reader: o.reader };
      const [after, before] = await Promise.all([askAll(o.finalArm, qs, plan), askAll(o.beforeArm, qs, plan)]);
      addUsage(usage, after.usage);
      addUsage(usage, before.usage);
      return { after: after.verdicts, before: before.verdicts };
    };
    const right = (v: Verdict | undefined) => (v?.runs ?? []).slice(0, 12).filter((run) => run.right).length;
    const once = await sample(missed, "pair4");
    for (const q of missed) pairs[q.id] = { copy: right(once.after.get(q.id)), before: right(once.before.get(q.id)), runs: 12, p: 1 };
    const kept = (t: Pair) => t.copy * 12 >= 10 * t.runs;
    // a drop 12 runs cannot call either way gets 12 more on both
    const unclear = missed.filter((q) => {
      const t = pairs[q.id]!;
      return !kept(t) && t.before > t.copy && fisherLower(t.copy, t.runs, t.before, t.runs) >= PAIR_ALPHA;
    });
    if (unclear.length) {
      const more = await sample(unclear, "pair4b");
      for (const q of unclear) {
        const t = pairs[q.id]!;
        t.copy += right(more.after.get(q.id));
        t.before += right(more.before.get(q.id));
        t.runs = 24;
      }
    }
    for (const q of missed) {
      const t = pairs[q.id]!;
      t.p = Math.round(fisherLower(t.copy, t.runs, t.before, t.runs) * 10000) / 10000;
      if (kept(t)) continue;
      (t.p < PAIR_ALPHA ? lost : unstable).push(q);
    }
  }
  const touched = o.questions.filter(o.touched);
  let sessionLost: number | null = null;
  if (o.sessionAnswers && touched.length) {
    const beforeSystem = memoryBlock(o.beforeArm);
    const afterSystem = memoryBlock(o.finalArm);
    const resumed = await askAll(o.finalArm, touched, {
      first: () => 3,
      kind: "session",
      reader: o.reader,
      system: () => beforeSystem,
      turn: (_, __, given) => withSystemChanges(given.turn, beforeSystem, afterSystem) ?? given.turn,
    });
    addUsage(usage, resumed.usage);
    sessionLost = touched.filter((q) => resumed.verdicts.get(q.id)?.verdict === "fail").length;
  }
  return { verdicts, lost, unstable, sessionLost, usage, pairs };
}

export async function measure(o: {
  bot: string; name: string; top6: boolean; engine: string;
  before: Files; final: Files; kept: readonly Change[];
  beforeArm: Arm; finalArm: Arm;
  bank: readonly Question[]; admitted: ReadonlySet<string>;
  sessionAnswers: boolean;
}): Promise<{ row: Row; usage: Usage; verdicts: Map<string, Verdict> }> {
  const usage = zero();
  const [memBefore, memAfter] = [o.before["MEMORY.md"] ?? "", o.final["MEMORY.md"] ?? ""];
  const moved = memBefore !== memAfter || !sameFiles(o.before, o.final);
  const diff = lineDiff(memBefore, memAfter);
  const rules = rulesLeft(memBefore, memAfter, loaded);
  const questions = o.bank.filter((q) => o.admitted.has(q.id));
  const touched = questions.filter((q) => touchedBy(q, o.kept));
  const beforeSystem = memoryBlock(o.beforeArm);
  const afterSystem = memoryBlock(o.finalArm);
  const gone = o.kept.flatMap((change) => change.text.split("\n"));
  const session = voidedInSessions(beforeSystem, afterSystem, gone);
  const scored = await scoreAnswers({ questions, touched: (q) => touchedBy(q, o.kept), beforeArm: o.beforeArm, finalArm: o.finalArm, sessionAnswers: o.sessionAnswers && !session.recycle });
  addUsage(usage, scored.usage);
  const { verdicts, lost, unstable, sessionLost, pairs } = scored;
  const filed = o.kept.filter((change) => filedKind(change.kind));
  let found = 0;
  for (const change of filed) if (rowsHold(await recallRows(o.finalArm, change.text.slice(0, 400), `find-${change.id}`), change.text)) found++;
  const hiddenTopics = new Set(filed.map((change) => change.topic!).filter((topic) => BACKUP_TOPIC.test(topic.slice("memory/".length)))).size;
  const undo = undoChecks(o.before, o.final, o.kept, o.engine);
  const shrink = size(memBefore) ? (size(memBefore) - size(memAfter)) / size(memBefore) : 0;
  return {
    usage,
    verdicts,
    row: {
      bot: o.bot,
      name: o.name,
      top6: o.top6,
      moved,
      memBefore: size(memBefore),
      memAfter: size(memAfter),
      shrinkPct: Math.round(shrink * 1000) / 10,
      loadedBefore: size(loaded(memBefore)),
      loadedAfter: size(loaded(memAfter)),
      totalBefore: treeBytes(o.before),
      totalAfter: treeBytes(o.final),
      treeAfter: treeSha(o.final),
      linesRemoved: diff.removed,
      linesAdded: diff.added,
      kept: o.kept.length,
      keptKinds: o.kept.reduce<Record<string, number>>((acc, change) => ((acc[change.kind] = (acc[change.kind] ?? 0) + 1), acc), {}),
      bank: o.bank.length,
      admitted: questions.length,
      touched: touched.length,
      lost: lost.length,
      lostG: lost.filter((q) => q.half === "G").length,
      lostH: lost.filter((q) => q.half === "H").length,
      lostIds: lost.map((q) => q.id),
      unstable: unstable.length,
      unstableIds: unstable.map((q) => q.id),
      pairs,
      rules: rules.rules,
      rulesMoved: rules.missing.length,
      sessionVoided: session.voided,
      sessionRecycle: session.recycle,
      sessionLost,
      filed: filed.length,
      findable: found,
      hiddenTopics,
      undoExact: undo.exact,
      undoLaterOk: undo.laterOk,
      undoShipped: undo.shipped,
    },
  };
}
