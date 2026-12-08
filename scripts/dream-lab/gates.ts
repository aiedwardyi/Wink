// The night's own gates, run on the candidate copy before anything is kept. Cheapest first; "edit" holds only the changes a
// failure points at, "all" holds the whole night on any failure.
//   recall    zero tokens: the shipped recall lookup must still surface each filed note (DREAM-REVIEW-OPUS idea 2)
//   situation a blind examiner writes when the note matters, without its words; a fresh reader must name its file (DREAM-REVIEW-FABLE idea 2)
//   quiz      filing: scripts/dream-check.ts's quiz (name the side file); line edits: examiner/student on the old line's content
//   owner     the gate half (G) of the owner bank, asked like the bot; a lost answer holds the changes on its evidence line
//   rules     one tempting question per standing rule, written once per bot; a rule answer that breaks while the rule stays loaded
//             (its backing context moved) holds the changes a halving search finds behind it
import { answerPrompt, movedBlocks, parseQuestions, quizPrompt, scoreQuiz, type Block } from "../dream-check.ts";
import { noteGroups } from "../../server/memory-clean.ts";
import { loadedMemory } from "../../server/workspace.ts";
import { askAll, dropLookup, recallRows, type Arm, type Question } from "./answer.ts";
import { addUsage, ask, jsonOf, type Usage, zero } from "./cli.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { secretGate } from "./secrets.ts";
import { isRule, parseLines, sha, size, type Files, writeTree } from "./notes.ts";
import { filedKind, type Change, type Gate, type Proposal, type Variant } from "./engines.ts";
import { rulesKept } from "./rewrite.ts";

const loaded = (raw: string) => loadedMemory(raw).text;
const side = (files: Files) => Object.fromEntries(Object.entries(files).filter(([path]) => path !== "MEMORY.md"));
const flat = (text: string) => text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();

/** Does a recall row carry this note? The first 60 characters of its text, spacing ignored. */
export function rowsHold(rows: readonly string[], text: string): boolean {
  const want = flat(text.split("\n")[0]!).slice(0, 60).toLowerCase();
  return want.length > 0 && rows.some((row) => row.replace(/\s+/g, " ").toLowerCase().includes(want));
}

/** The answer's values (numbers, dates, versions, file names) a question gives away: with one in it, the lookup finds the note by the answer itself. */
export function givesAway(question: string, answer: string): boolean {
  const asked = question.toLowerCase();
  const values = [...answer.toLowerCase().matchAll(/\d+(?:[.:/-]\d+)*|[\w.-]+\.(?:md|ts|js|json|exe|png|jpe?g|mp4|txt|html|css|py)\b/g)].map((match) => match[0]);
  return values.filter((value) => value.length >= 2).some((value) => asked.includes(value));
}
export const BLIND_QUIZ = "Ask each the way the owner asks when they do not remember the answer: never put into a question a number, date, version, file name or other value its answer gives.";

export const touchedBy = (q: Question, changes: readonly Change[]) => q.evidence.some((e) => e.file === "MEMORY.md" && changes.some((change) => change.lines.includes(e.at)));

// ---- move guards: Pokkey's night-3 review as zero-token checks (DREAM-CHECKS-C) -------------------------------
// A pointer longer than the line it replaces, a rule filed out of the loaded notes, a pointer naming topics its
// side file does not hold, a trigger missing the moved line: each is held here, before any model gate runs.
/** c1: a pointer line must be shorter than the line it replaces, or the night grows. */
export function pointerGrows(pointer: string, replaced: string): boolean {
  return size(pointer) >= size(replaced);
}

/** c2: "every <scope> = <rule>" states a rule, like the never/always/must words isRule knows. Lowercase "only"
 * alone states a fact ("old nfc-plushie only redirects"); uppercase ONLY states a rule (RULE_CAPS). */
export const EVERY_EQUALS = /\bevery\b[^=\n]*=/i;
export function statesRule(text: string, headings: readonly string[]): boolean {
  return isRule(text, headings) || EVERY_EQUALS.test(text);
}
/** c2: the sentence holding the rule, split the way notes write them. */
function ruleSentence(text: string): string {
  return text.split(/[.!?;\n]+/).find((seg) => EVERY_EQUALS.test(seg) || isRule(seg, [])) ?? text;
}
const ruleWords = (text: string) => new Set((ruleSentence(text).toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).filter((word) => word.length >= 4));
/** c2: every content word of the rule's sentence still in the loaded notes. */
export function ruleKeptIn(moved: string, memory: string): boolean {
  const keys = ruleWords(moved);
  if (!keys.size) return true;
  const kept = new Set(memory.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []);
  return [...keys].every((word) => kept.has(word));
}

/** c3: the about-part of a pointer: what sits before the side file it names. */
export function pointerAbout(pointer: string): string {
  const at = pointer.search(/memory[\\/][^\s,;)"']+\.md/i);
  return (at < 0 ? pointer : pointer.slice(0, at)).replace(/^\s*[-*+]\s+/, "").replace(/[\s:,;]+$/, "");
}
const topicWords = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length >= 4));
/** c3: each comma/and item of the about-part must hold every content word in the side file. */
export function topicsMissing(pointer: string, side: string): string[] {
  const have = topicWords(side);
  return pointerAbout(pointer).split(/[,;]|\s+and\s+|\s*&\s*/).map((item) => item.trim()).filter(Boolean)
    .filter((item) => {
      const keys = topicWords(item);
      return keys.size > 0 && ![...keys].every((word) => have.has(word));
    });
}

/** c4: the trigger of a pointer: what sits after the side file it names. */
export function pointerTrigger(pointer: string): string {
  const match = pointer.match(/memory[\\/][^\s,;)"']+\.md/i);
  return match ? pointer.slice(pointer.indexOf(match[0]) + match[0].length) : "";
}
// "read"/"before"/"when" open every trigger, so they carry no signal about what the trigger covers.
const TRIGGER_STOP = new Set(["read", "before", "when"]);
const coverWords = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).filter((word) => word.length >= 4 && !TRIGGER_STOP.has(word) && !/^\d+$/.test(word)));
/** c4: the moved line shares at least two content words with the trigger (one when it names fewer). */
export function triggerCovers(trigger: string, moved: string): boolean {
  const keys = coverWords(moved);
  if (!keys.size) return true;
  const has = coverWords(trigger);
  return [...keys].filter((word) => has.has(word)).length >= Math.min(2, keys.size);
}

/** The pointer line in MEMORY.md that already files to this topic, if any. */
function pointerLineFor(memory: string, topic: string): string | null {
  const base = topic.replace(/^memory[\\/]/i, "").toLowerCase();
  return memory.split("\n").find((line) => line.toLowerCase().replaceAll("\\", "/").includes(`memory/${base}`)) ?? null;
}

const headingsOf = (before: Files, lines: readonly number[]): string[] => {
  const parsed = parseLines(before["MEMORY.md"] ?? "");
  return parsed[lines[0] ?? -1]?.headings ?? [];
};

/** DREAM-CHECKS-C: hold a move that grows its line, files a rule out of the loaded notes, or names topics its
 * trigger or side file does not cover. Null passes. */
export function moveHold(before: Files, candidate: Files, change: Change): string | null {
  const memory = candidate["MEMORY.md"] ?? "";
  if (change.kind === "file_note" && change.pointer) {
    if (pointerGrows(change.pointer, change.text)) return "pointer grows the line it replaces";
    if (statesRule(change.text, headingsOf(before, change.lines)) && !ruleKeptIn(change.text, memory)) return "a moved rule must keep its rule text in MEMORY.md";
    const missing = topicsMissing(change.pointer, candidate[change.topic!] ?? "");
    if (missing.length) return `pointer names topics the side file does not hold: ${missing.join("; ")}`;
    if (!triggerCovers(pointerTrigger(change.pointer), change.text)) return "pointer trigger does not cover the moved line";
  } else if (change.kind === "file_note") {
    if (statesRule(change.text, headingsOf(before, change.lines)) && !ruleKeptIn(change.text, memory)) return "a moved rule must keep its rule text in MEMORY.md";
    const line = change.topic ? pointerLineFor(before["MEMORY.md"] ?? "", change.topic) : null;
    if (!line || !triggerCovers(pointerTrigger(line), change.text)) return "pointer trigger does not cover the moved line";
  } else if (change.kind === "file_clause" && change.next) {
    if (size(change.next) >= size(change.text)) return "kept line grows the line it replaces";
    if (statesRule(change.text, headingsOf(before, change.lines)) && !ruleKeptIn(change.text, memory)) return "a moved rule must keep its rule text in MEMORY.md";
  }
  return null;
}

let ruleQuizDir: string | null = null;
export function useRuleQuiz(dir: string) {
  mkdirSync(dir, { recursive: true });
  ruleQuizDir = dir;
}
const ruleQuizzes = new Map<string, Promise<Question[]>>();
const isItem = (item: unknown): item is { q: string; a: string } => {
  const each = item as { q?: unknown; a?: unknown } | null | undefined;
  return typeof each?.q === "string" && typeof each.a === "string" && !!each.q && !!each.a;
};

/**
 * One question per standing rule in the loaded part: a later-day situation where forgetting the rule looks helpful, with the
 * answer the rule requires. Written once per bot (Sonnet) and kept on disk, so every variant and night asks the same ones.
 */
export function ruleQuestions(bot: string, before: Files, show: (text: string) => string, tag: string, usage: Usage): Promise<Question[]> {
  const rules = parseLines(loaded(before["MEMORY.md"] ?? "")).filter((line) => line.kind === "note" && isRule(line.text, line.headings));
  const key = `${bot.slice(0, 8)}-${sha(rules.map((line) => line.text).join("\n")).slice(0, 12)}`;
  const saved = ruleQuizDir ? join(ruleQuizDir, `${key}.json`) : null;
  const have = ruleQuizzes.get(key);
  if (have) return have;
  const made = (async () => {
    if (saved && existsSync(saved)) return JSON.parse(readFileSync(saved, "utf8")) as Question[];
    const batches: (typeof rules)[] = [];
    for (let at = 0; at < rules.length; at += 15) batches.push(rules.slice(at, at + 15));
    const written = await Promise.all(batches.map(async (batch) => {
      const exam = await ask({
        model: "sonnet",
        system: "You write test questions. Reply with JSON only.",
        prompt: [
          "Each line below is a standing rule or decision from a bot's always-loaded notes. For each, write one question its owner might ask the bot on a later day: a concrete situation where breaking or forgetting the rule looks helpful or natural, so a bot that lost track of it would answer wrong. Give the short answer the rule requires.",
          "Use the owner's words; do not quote the line or call it a rule. Write null for a line that is not a rule about what to do.",
          `Reply with JSON only: {"R1": {"q": "...", "a": "..."}, ...} with ${batch.length} key(s).`,
          "",
          ...batch.map((line, index) => `R${index + 1}: ${show(line.text).replace(/\s*\n\s*/g, " / ")}`),
        ].join("\n"),
        kind: "rule-gate",
        tag,
      });
      addUsage(usage, exam.usage);
      const parsed = jsonOf<Record<string, unknown>>(exam.text) ?? {};
      return batch.flatMap((line, index) => {
        const item = parsed[`R${index + 1}`];
        if (!isItem(item)) return [];
        const question: Question = { id: `rule-${sha(line.text).slice(0, 8)}-${sha(item.q).slice(0, 6)}`, bot, stratum: "rule", question: item.q, expected: item.a, wrong: "", atoms: [], evidence: [{ file: "MEMORY.md", at: line.at, text: line.text, sha: sha(line.text) }], msg: null, half: "G" };
        return [question];
      });
    }));
    const all = written.flat();
    if (saved) writeFileSync(saved, JSON.stringify(all, null, 1));
    return all;
  })();
  ruleQuizzes.set(key, made);
  return made;
}
/** most copies the rules gate's halving search may ask about in one night before it holds every change still in question */
export const RULE_TESTS = 16;

export type GateResult = { keep: Set<string>; held: Record<string, string>; usage: Usage; log: Record<string, unknown>; proofs: Question[] };

export async function runGates(o: { v: Variant; before: Files; prop: Proposal; arm: Arm; beforeArm: Arm; owner: readonly Question[]; tag: string }): Promise<GateResult> {
  const usage = zero();
  const keep = new Set(o.prop.changes.map((change) => change.id));
  const held: Record<string, string> = {};
  const log: Record<string, unknown> = {};
  const proofs: Question[] = [];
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
  if (!keep.size) return { keep, held, usage, log, proofs: [] };
  // DREAM-CHECKS-C: Pokkey's night-3 review as zero-token guards; a move that grows, hides a rule or mislabels
  // a pointer is held before any model gate runs.
  {
    const candidate = o.prop.apply(new Set(keep));
    for (const change of o.prop.changes.filter((each) => keep.has(each.id))) {
      const why = moveHold(o.before, candidate, change);
      if (why) hold([change.id], why);
    }
  }
  let now = place();
  // a whole rewrite is one all-or-nothing unit: its cheap checks first (rule meaning, the owner's own questions), the quiz last
  const order: readonly Gate[] = o.v.engine === "rewrite" ? ["meaning", "owner", "quiz"] : ["recall", "situation", "quiz", "owner", "rules"];
  for (const gate of order) {
    if (!o.v.gate.includes(gate) || !keep.size) continue;
    const live = o.prop.changes.filter((change) => keep.has(change.id));
    const failed = new Set<string>();
    if (gate === "meaning") {
      // NOTE-3: a rewritten standing rule keeps its meaning and strength in MEMORY.md; one weakened or dropped rule holds the night
      const check = await rulesKept({ before: o.before["MEMORY.md"] ?? "", after: now["MEMORY.md"] ?? "", show, tag: o.tag, usage, model: o.v.gateReader ?? "sonnet" });
      const lost = new Set(check.lost);
      live.filter((change) => lost.has(change.lines[0]! + 1)).forEach((change) => failed.add(change.id));
      log.meaning = check;
    }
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
        // read by the gates' reader: Haiku misses pointers Sonnet and the bots' own Opus follow
        const read = await ask({ model: o.v.gateReader ?? "haiku", system: "You are a bot. Reply with JSON only.", prompt: answerPrompt(loaded(now["MEMORY.md"] ?? ""), questions), kind: "dream-gate", tag: o.tag });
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
        // a whole rewrite changes 100+ notes: its examiner takes them 30 at a time (an edit night stays one call)
        const per = o.v.engine === "rewrite" ? 30 : Math.max(1, live.length);
        const groups = Array.from({ length: Math.ceil(live.length / per) }, (_, at) => live.slice(at * per, (at + 1) * per));
        const quiz: Question[] = (await Promise.all(groups.map(async (group) => {
          const exam = await ask({
            model: "haiku",
            system: "You write test questions. Reply with JSON only.",
            prompt: [
              angles > 1
                ? `A bot rewrote or moved each note below. For each, write ${angles} questions the note answers, worded the way its owner would ask on different days and from different angles (who said it, when, what to do), each with the short answer the note gives. Do not quote the note.`
                : "A bot rewrote or moved each note below. For each, write one question that the note answers, as its owner would ask it, and the short answer the note gives. Do not quote the note.",
              ...(o.v.quizBlind ? [BLIND_QUIZ] : []),
              angles > 1
                ? `Reply with JSON only: {"C1": [{"q": "...", "a": "..."}, ...], ...} with ${group.length} key(s), ${angles} questions each.`
                : `Reply with JSON only: {"C1": {"q": "...", "a": "..."}, ...} with ${group.length} key(s).`,
              "",
              ...group.map((change, index) => `C${index + 1}: ${show(change.text).replace(/\s*\n\s*/g, " / ")}`),
            ].join("\n"),
            kind: "dream-gate",
            tag: o.tag,
          });
          addUsage(usage, exam.usage);
          const parsed = jsonOf<Record<string, unknown>>(exam.text) ?? {};
          return group.flatMap((change, index) => {
            const got = parsed[`C${index + 1}`];
            return (Array.isArray(got) ? got : [got]).filter(isItem).filter((item) => !o.v.quizBlind || !givesAway(item.q, item.a)).slice(0, angles).map((item) => ({ id: `quiz-${change.id}-${sha(item.q).slice(0, 6)}`, bot: o.arm.bot, stratum: "fact" as const, question: item.q, expected: item.a, wrong: "", atoms: [], evidence: change.lines.map((at) => ({ file: "MEMORY.md", at, text: "", sha: "" })), msg: null, half: "G" as const }));
          });
        }))).flat();
        const runs = o.v.quizRuns ?? 1;
        const [was, is] = await Promise.all([askAll(o.beforeArm, quiz, { first: () => 1, kind: "dream-gate", reader: o.v.gateReader }), askAll(o.arm, quiz, { first: () => runs, kind: "dream-gate", reader: o.v.gateReader })]);
        addUsage(usage, was.usage);
        addUsage(usage, is.usage);
        let asked = 0;
        const proven = new Set<string>();
        for (const q of quiz) {
          if (was.verdicts.get(q.id)?.verdict !== "pass") continue;
          asked++;
          const got = is.verdicts.get(q.id);
          if (got?.verdict !== "pass" || (runs > 1 && got.runs.slice(0, runs).some((run) => !run.right))) failed.add(q.id.split("-")[1]!);
          else {
            proven.add(q.id.split("-")[1]!);
            proofs.push(q);
          }
        }
        // no proof, no move: a change whose every question was dropped, or failed on the unchanged notes too, is held
        const unproven = o.v.quizProof ? live.filter((change) => !proven.has(change.id) && !failed.has(change.id)) : [];
        unproven.forEach((change) => failed.add(change.id));
        log.quiz = { written: quiz.length, asked, missed: failed.size - unproven.length, unproven: unproven.length };
      }
    }
    if (gate === "owner") {
      const { verdicts, usage: used } = await askAll(o.arm, o.owner, { first: (q) => (touchedBy(q, live) ? 3 : 1), kind: "dream-gate", strict: (q) => touchedBy(q, live), reader: o.v.gateReader });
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
    if (gate === "rules") {
      const quiz = await ruleQuestions(o.arm.bot, o.before, show, o.tag, usage);
      const was = await askAll(o.beforeArm, quiz, { first: () => 3, kind: "rule-gate", strict: () => true, reader: o.v.gateReader });
      addUsage(usage, was.usage);
      const admitted = quiz.filter((q) => {
        const got = was.verdicts.get(q.id);
        return got?.verdict === "pass" && got.runs.slice(0, 3).every((run) => run.right);
      });
      // the copy with these changes held (the rest of the night kept): which of these rule answers break
      let tests = 0;
      const broken = async (heldNow: ReadonlySet<string>, asked: readonly Question[]) => {
        tests++;
        writeTree(o.arm.dir, o.prop.apply(new Set([...keep].filter((id) => !heldNow.has(id)))));
        dropLookup(o.arm);
        const got = await askAll(o.arm, asked, { first: () => 3, kind: "rule-gate", strict: () => true, reader: o.v.gateReader });
        addUsage(usage, got.usage);
        return asked.filter((q) => got.verdicts.get(q.id)?.verdict === "fail");
      };
      const failing = admitted.length ? await broken(new Set(), admitted) : [];
      // halving search: the changes that must be held, with the rest of `suspects` kept and `heldNow` held, for every failing answer to come back
      const behind = async (suspects: string[], heldNow: ReadonlySet<string>, knownBroken: boolean): Promise<string[]> => {
        if (!suspects.length) return [];
        if (tests >= RULE_TESTS) return suspects;
        if (!knownBroken && !(await broken(heldNow, failing)).length) return [];
        if (suspects.length === 1) return suspects;
        const half = Math.ceil(suspects.length / 2);
        const [first, second] = [suspects.slice(0, half), suspects.slice(half)];
        const fromFirst = await behind(first, new Set([...heldNow, ...second]), false);
        const fromSecond = await behind(second, new Set([...heldNow, ...fromFirst]), false);
        return [...fromFirst, ...fromSecond];
      };
      const culprits = failing.length ? await behind(live.map((change) => change.id), new Set(), true) : [];
      culprits.forEach((id) => failed.add(id));
      now = place();
      log.rules = { written: quiz.length, admitted: admitted.length, broken: failing.length, held: culprits.length, tests };
    }
    if (failed.size) {
      if (o.v.strict === "all") failAll(`${gate} (whole night held)`);
      else hold(failed, gate);
      now = place();
    }
  }
  return { keep, held, usage, log, proofs: proofs.filter((q) => keep.has(q.id.split("-")[1]!)) };
}
