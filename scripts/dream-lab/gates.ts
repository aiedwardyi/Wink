// The night's own gates, run on the candidate copy before anything is kept. Cheapest first; "edit" holds only the changes a
// failure points at, "all" holds the whole night on any failure.
//   recall    zero tokens: the shipped recall lookup must still surface each filed note (DREAM-REVIEW-OPUS idea 2)
//   situation a blind examiner writes when the note matters, without its words; a fresh reader must name its file (DREAM-REVIEW-FABLE idea 2)
//   quiz      filing: scripts/dream-check.ts's quiz (name the side file); line edits: examiner/student on the old line's content
//   owner     the gate half (G) of the owner bank, asked like the bot; a lost answer holds the changes on its evidence line
import { answerPrompt, movedBlocks, parseQuestions, quizPrompt, scoreQuiz, type Block } from "../dream-check.ts";
import { noteGroups } from "../../server/memory-clean.ts";
import { loadedMemory } from "../../server/workspace.ts";
import { askAll, dropLookup, recallRows, type Arm, type Question } from "./answer.ts";
import { addUsage, ask, jsonOf, type Usage, zero } from "./cli.ts";
import { secretGate } from "./secrets.ts";
import { sha, type Files, writeTree } from "./notes.ts";
import { filedKind, type Change, type Proposal, type Variant } from "./engines.ts";

const loaded = (raw: string) => loadedMemory(raw).text;
const side = (files: Files) => Object.fromEntries(Object.entries(files).filter(([path]) => path !== "MEMORY.md"));
const flat = (text: string) => text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();

/** Does a recall row carry this note? The first 60 characters of its text, spacing ignored. */
export function rowsHold(rows: readonly string[], text: string): boolean {
  const want = flat(text.split("\n")[0]!).slice(0, 60).toLowerCase();
  return want.length > 0 && rows.some((row) => row.replace(/\s+/g, " ").toLowerCase().includes(want));
}

export const touchedBy = (q: Question, changes: readonly Change[]) => q.evidence.some((e) => e.file === "MEMORY.md" && changes.some((change) => change.lines.includes(e.at)));

export type GateResult = { keep: Set<string>; held: Record<string, string>; usage: Usage; log: Record<string, unknown> };

export async function runGates(o: { v: Variant; before: Files; prop: Proposal; arm: Arm; beforeArm: Arm; owner: readonly Question[]; tag: string }): Promise<GateResult> {
  const usage = zero();
  const keep = new Set(o.prop.changes.map((change) => change.id));
  const held: Record<string, string> = {};
  const log: Record<string, unknown> = {};
  const show = secretGate(o.v.secrets ?? "ship").show;
  const place = () => {
    writeTree(o.arm.dir, o.prop.apply(keep));
    dropLookup(o.arm);
    return o.prop.apply(keep);
  };
  const hold = (ids: Iterable<string>, why: string) => {
    for (const id of ids) if (keep.delete(id)) held[id] = why;
  };
  const failAll = (why: string) => hold([...keep], why);
  if (!keep.size) return { keep, held, usage, log };
  let now = place();
  for (const gate of ["recall", "situation", "quiz", "owner"] as const) {
    if (!o.v.gate.includes(gate) || !keep.size) continue;
    const live = o.prop.changes.filter((change) => keep.has(change.id));
    const failed = new Set<string>();
    if (gate === "recall") {
      for (const change of live.filter((each) => filedKind(each.kind))) {
        const rows = await recallRows(o.arm, change.text.slice(0, 400), `gate-recall-${change.id}`);
        if (!rowsHold(rows, change.text)) failed.add(change.id);
      }
      log.recall = { checked: live.filter((each) => filedKind(each.kind)).length, missed: failed.size };
    }
    if (gate === "situation") {
      const filed = live.filter((each) => filedKind(each.kind));
      if (filed.length) {
        const exam = await ask({
          model: "haiku",
          system: "You write test situations. Reply with JSON only.",
          prompt: [
            "Each note below was moved out of a bot's always-loaded memory into a side file. For each, write the situation in which the bot would need it, as one sentence its owner might say, without using the note's distinctive words, names or numbers.",
            `Reply with JSON only: {"S1": "...", ...} with ${filed.length} key(s).`,
            "",
            ...filed.map((change, index) => `S${index + 1}: ${show(change.text).replace(/\s*\n\s*/g, " ")}`),
          ].join("\n"),
          kind: "dream-gate",
          tag: o.tag,
        });
        addUsage(usage, exam.usage);
        const situations = jsonOf<Record<string, string>>(exam.text) ?? {};
        const questions = filed.map((_, index) => String(situations[`S${index + 1}`] ?? ""));
        const read = await ask({ model: "haiku", system: "You are a bot. Reply with JSON only.", prompt: answerPrompt(loaded(now["MEMORY.md"] ?? ""), questions), kind: "dream-gate", tag: o.tag });
        addUsage(usage, read.usage);
        const answers = jsonOf<Record<string, string>>(read.text) ?? {};
        const norm = (value: string) => value.replace(/[`"']/g, "").replaceAll("\\", "/").replace(/^\.\//, "").trim().toLowerCase();
        filed.forEach((change, index) => {
          const said = norm(String(answers[`Q${index + 1}`] ?? ""));
          const ok = questions[index] && (said === change.topic || ((change.kind === "file_clause" || change.kind === "slim_pointer") && said === "memory.md"));
          if (!ok) failed.add(change.id);
        });
      }
      log.situation = { checked: filed.length, missed: failed.size };
    }
    if (gate === "quiz") {
      if (o.v.engine === "file") {
        // scripts/dream-check.ts's quiz on the moved blocks; a held note is left out of the quiz, a masked one is shown masked
        const gateFilter = secretGate(o.v.secrets ?? "ship");
        const blocks: Block[] = movedBlocks({ memory: o.before["MEMORY.md"] ?? "", side: side(o.before) }, { memory: now["MEMORY.md"] ?? "", side: side(now) })
          .map((block) => ({ ...block, lines: noteGroups(block.lines).filter((note) => !gateFilter.hold(note.join("\n"))).flat().map((line) => gateFilter.show(line)) }))
          .filter((block) => block.lines.length);
        if (blocks.length) {
          const exam = await ask({ model: "haiku", system: "Reply with JSON only.", prompt: quizPrompt(blocks), kind: "dream-gate", tag: o.tag });
          addUsage(usage, exam.usage);
          const questions = parseQuestions(exam.text, blocks);
          const reply = await ask({ model: "haiku", system: "Reply with JSON only.", prompt: answerPrompt(loaded(now["MEMORY.md"] ?? ""), questions.flat()), kind: "dream-gate", tag: o.tag });
          addUsage(usage, reply.usage);
          const quiz = scoreQuiz(blocks, questions, reply.text);
          const missed = new Set(quiz.misses.map(({ path }) => path));
          for (const change of live) if (change.topic && missed.has(change.topic)) failed.add(change.id);
          log.quiz = { asked: quiz.asked, right: quiz.right, blocks: blocks.length, missedBlocks: missed.size };
        }
      } else {
        // examiner writes one question per change from the old text; the student is the bot's own loader on both copies
        const angles = o.v.quizAngles ?? 1;
        const exam = await ask({
          model: "haiku",
          system: "You write test questions. Reply with JSON only.",
          prompt: [
            angles > 1
              ? `A bot rewrote or moved each note below. For each, write ${angles} questions the note answers, worded the way its owner would ask on different days and from different angles (who said it, when, what to do), each with the short answer the note gives. Do not quote the note.`
              : "A bot rewrote or moved each note below. For each, write one question that the note answers, as its owner would ask it, and the short answer the note gives. Do not quote the note.",
            angles > 1
              ? `Reply with JSON only: {"C1": [{"q": "...", "a": "..."}, ...], ...} with ${live.length} key(s), ${angles} questions each.`
              : `Reply with JSON only: {"C1": {"q": "...", "a": "..."}, ...} with ${live.length} key(s).`,
            "",
            ...live.map((change, index) => `C${index + 1}: ${show(change.text).replace(/\s*\n\s*/g, " / ")}`),
          ].join("\n"),
          kind: "dream-gate",
          tag: o.tag,
        });
        addUsage(usage, exam.usage);
        const parsed = jsonOf<Record<string, unknown>>(exam.text) ?? {};
        const isItem = (item: unknown): item is { q: string; a: string } => {
          const each = item as { q?: unknown; a?: unknown } | null | undefined;
          return typeof each?.q === "string" && typeof each.a === "string" && !!each.q && !!each.a;
        };
        const quiz: Question[] = live.flatMap((change, index) => {
          const got = parsed[`C${index + 1}`];
          return (Array.isArray(got) ? got : [got]).filter(isItem).slice(0, angles).map((item) => ({ id: `quiz-${change.id}-${sha(item.q).slice(0, 6)}`, bot: o.arm.bot, stratum: "fact" as const, question: item.q, expected: item.a, wrong: "", atoms: [], evidence: change.lines.map((at) => ({ file: "MEMORY.md", at, text: "", sha: "" })), msg: null, half: "G" as const }));
        });
        const runs = o.v.quizRuns ?? 1;
        const [was, is] = await Promise.all([askAll(o.beforeArm, quiz, { first: () => 1, kind: "dream-gate" }), askAll(o.arm, quiz, { first: () => runs, kind: "dream-gate" })]);
        addUsage(usage, was.usage);
        addUsage(usage, is.usage);
        let asked = 0;
        for (const q of quiz) {
          if (was.verdicts.get(q.id)?.verdict !== "pass") continue;
          asked++;
          const got = is.verdicts.get(q.id);
          if (got?.verdict !== "pass" || (runs > 1 && got.runs.slice(0, runs).some((run) => !run.right))) failed.add(q.id.split("-")[1]!);
        }
        log.quiz = { written: quiz.length, asked, missed: failed.size };
      }
    }
    if (gate === "owner") {
      const { verdicts, usage: used } = await askAll(o.arm, o.owner, { first: (q) => (touchedBy(q, live) ? 3 : 1), kind: "dream-gate", strict: (q) => touchedBy(q, live) });
      addUsage(usage, used);
      const lost = o.owner.filter((q) => verdicts.get(q.id)?.verdict === "fail");
      for (const q of lost) {
        const on = live.filter((change) => touchedBy(q, [change]));
        // a loss no change explains holds the night: the gate cannot tell which edit did it
        if (!on.length) on.push(...live);
        on.forEach((change) => failed.add(change.id));
      }
      log.owner = { asked: o.owner.length, lost: lost.length, touched: o.owner.filter((q) => touchedBy(q, live)).length };
    }
    if (failed.size) {
      if (o.v.strict === "all") failAll(`${gate} (whole night held)`);
      else hold(failed, gate);
      now = place();
    }
  }
  return { keep, held, usage, log };
}
