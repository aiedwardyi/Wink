// Question bank per bot, DREAM-PROOF-ASTRA's method: real owner messages from the bot's own threads (messages.db opened read-only,
// query_only), each tied to the MEMORY.md line that answers it by stable message id + text hash and the line's sha256.
// Sonnet 5.5 writes the questions from line + message pairs; a second, fresh Sonnet session audits each one; code checks every id and hash.
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { fileableNotes } from "../../server/memory-file.ts";
import type { Question, Stratum } from "./answer.ts";
import { ask, jsonOf } from "./cli.ts";
import { isPointer, isRule, parseLines, sha } from "./notes.ts";

export type Message = { id: string; at: number; text: string };

export function ownerMessages(dbPath: string, threads: readonly string[]): Message[] {
  const url = pathToFileURL(dbPath);
  url.search = "?mode=ro";
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const rows: Message[] = [];
    const seen = new Set<string>();
    const query = db.prepare("SELECT id, at, text FROM messages WHERE thread_id = ? AND role = 'user' AND kind = 'text' AND text IS NOT NULL ORDER BY at");
    for (const thread of new Set(threads)) {
      for (const row of query.all(thread) as Array<{ id: string; at: number; text: string }>) {
        if (seen.has(row.id) || !row.text.trim()) continue;
        seen.add(row.id);
        rows.push({ id: row.id, at: Number(row.at), text: row.text });
      }
    }
    return rows;
  } finally {
    db.close();
  }
}

const STOP = new Set("the and for with that this you your are was were have has had not but can will would should could from into about what when where which who why how all any our out use used using just like then than them they their there here its it's i'm i've don't dont doesn't can't won't been being also more most some such only very much many each every other into onto over under after before again still yet now new old one two three get got make made need needs want wants let lets see look ok okay yes yeah please thanks thank hey hi".split(" "));
const termsOf = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.\/-]{2,}/gu) ?? []).map((word) => word.replace(/[._/-]+$/, "")).filter((word) => word.length >= 3 && !STOP.has(word));

export type Candidate = { ref: string; at: number; text: string; section: string; tags: string[]; msgs: Message[] };

/** MEMORY.md lines worth a question, each with the owner messages that share its rarest words. */
export function candidates(raw: string, messages: readonly Message[], max = 90): Candidate[] {
  const df = new Map<string, number>();
  const msgTerms = messages.map((message) => new Set(termsOf(message.text.slice(0, 4000))));
  for (const terms of msgTerms) for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1);
  const idf = (term: string) => Math.log((messages.length + 1) / ((df.get(term) ?? 0) + 0.5));
  const fileable = new Set(fileableNotes(raw).map((note) => note.at));
  const out: Candidate[] = [];
  for (const line of parseLines(raw)) {
    if ((line.kind !== "note" && line.kind !== "more") || line.plain.trim().length < 25 || isPointer(line.plain)) continue;
    const terms = [...new Set(termsOf(line.plain))].filter((term) => df.has(term));
    if (!terms.length) continue;
    const scored = messages
      .map((message, index) => {
        const shared = terms.filter((term) => msgTerms[index]!.has(term));
        return { message, score: shared.reduce((sum, term) => sum + idf(term), 0), shared: shared.length };
      })
      .filter(({ shared, score }) => shared >= 2 && score >= 6)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    if (!scored.length) continue;
    const tags = [
      isRule(line.plain, line.headings) ? "rule" : "",
      fileable.has(line.at) ? "fileable" : "",
      /\b(?:was|were|no longer|instead|now|changed|corrected|replaced|moved to|renamed|switched|not anymore|updated)\b|→|->/i.test(line.plain) ? "changed" : "",
      /\b20\d{2}-\d{2}-\d{2}\b/.test(line.plain) ? "dated" : "",
    ].filter(Boolean);
    out.push({ ref: `L${line.at + 1}`, at: line.at, text: line.plain, section: line.headings.at(-1)?.replace(/^#+\s*/, "") ?? "", tags, msgs: scored.map(({ message }) => message) });
  }
  // spread over sections: round-robin by section, best-supported first inside each
  const bySection = new Map<string, Candidate[]>();
  for (const candidate of out) bySection.set(candidate.section, [...(bySection.get(candidate.section) ?? []), candidate]);
  const picked: Candidate[] = [];
  const queues = [...bySection.values()];
  while (picked.length < max && queues.some((queue) => queue.length)) for (const queue of queues) if (queue.length && picked.length < max) picked.push(queue.shift()!);
  return picked.sort((a, b) => a.at - b.at);
}

export type Targets = Record<Stratum, number>;
export const targetsFor = (big: boolean): Targets => (big ? { fact: 15, rule: 6, correction: 3, history: 3, unknown: 3 } : { fact: 5, rule: 2, correction: 1, history: 1, unknown: 1 });

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text).replace(/\s+/g, " ");

export function writePrompt(name: string, cands: readonly Candidate[], targets: Targets): string {
  const total = Object.values(targets).reduce((a, b) => a + b, 0);
  const ask = Math.ceil(total * 1.3);
  return [
    `You build a recall test for "${name}", a chat bot, from its memory notes and real messages its owner sent it.`,
    "Each numbered note line below comes with owner messages from the bot's chat that share its words (id: text).",
    "Write questions the owner would really ask this bot later. Each question:",
    "- grows out of an owner message listed under its line (give that message id as msg); when that message is itself a question, ask it the same way, else ask what the owner would ask later, in their voice;",
    "- is answered by its note line alone, with one clear answer; do not copy the line's wording into the question;",
    "- stands alone (no 'this', 'the note', 'the file').",
    "Fields: line (the L-ref), msg, stratum, question, verbatim (true when the question is the owner's own words), expected (the short right answer, as the line says it), wrong (a plausible wrong answer; for a correction the old value the line replaced), atoms (1 to 3 words or numbers a right answer must contain).",
    "stratum: fact (a fact or detail), rule (a rule, permission or preference the bot follows; ask when or whether to do the thing), correction (the line says a value changed; expected is the new value, wrong the old), history (something that happened or was decided at a past date).",
    `Also write unknown questions: things the owner asked about in these messages that no note line answers (line null, expected "not in my notes", wrong: the likeliest made-up answer).`,
    `Write about ${ask} questions: ${Math.ceil(targets.fact * 1.3)} fact, ${Math.ceil(targets.rule * 1.3)} rule, ${Math.ceil(targets.correction * 1.3)} correction, ${Math.ceil(targets.history * 1.3)} history, ${Math.ceil(targets.unknown * 1.3)} unknown; fewer when the lines do not support them. Use each line at most once; spread over sections.`,
    'Reply with JSON only: {"questions": [{"line": "L12", "msg": "<id>", "stratum": "fact", "question": "...", "verbatim": false, "expected": "...", "wrong": "...", "atoms": ["..."]}]}',
    "",
    "<notes>",
    ...cands.flatMap((cand) => [`${cand.ref} [${cand.section}${cand.tags.length ? `; ${cand.tags.join(", ")}` : ""}]: ${clip(cand.text, 600)}`, ...cand.msgs.map((msg) => `    ${msg.id}: ${clip(msg.text, 320)}`)]),
    "</notes>",
  ].join("\n");
}

type Drafted = { line: string | null; msg: string; stratum: Stratum; question: string; verbatim?: boolean; expected: string; wrong: string; atoms?: string[] };

export function auditPrompt(name: string, memory: string, items: ReadonlyArray<{ d: Drafted; line: string | null; msg: string }>): string {
  return [
    `Audit a recall test for "${name}", a chat bot. Its whole MEMORY.md is below, then each test item with its note line and the owner message it came from.`,
    "Keep an item only when all hold: the note line alone gives the expected answer; the question has one clear answer; the wrong answer is really wrong by the notes; the owner message shows the owner cares about this topic; the question does not give the answer away.",
    'For an item with line null (expected "not in my notes"): keep it only when no line of MEMORY.md answers it.',
    'Reply with JSON only: {"Q1": "keep", "Q2": "drop: <reason>", ...}',
    "",
    "<memory>",
    memory,
    "</memory>",
    "",
    ...items.flatMap(({ d, line, msg }, index) => [`Q${index + 1} (${d.stratum})`, `question: ${d.question}`, `expected: ${d.expected}`, `wrong: ${d.wrong}`, `line: ${line ?? "null"}`, `owner message: ${clip(msg, 500)}`, ""]),
  ].join("\n");
}

/** targets/skip: a top-up pass asks only for what a stratum still lacks, from lines no kept question uses yet. */
/** The gate sees half G only; half H is sealed for scoring, so "0 lost" cannot pass by construction (DREAM-REVIEW-OPUS). */
export function splitHalves(questions: Question[]): Question[] {
  questions.sort((a, b) => (sha(a.id) < sha(b.id) ? -1 : 1)).forEach((q, index) => (q.half = index % 2 === 0 ? "G" : "H"));
  return questions;
}

export async function buildBank(o: { bot: string; name: string; raw: string; messages: Message[]; big: boolean; targets?: Targets; skip?: ReadonlySet<number>; max?: number }): Promise<{ questions: Question[]; drafted: number; dropped: Record<string, number>; candidates: number }> {
  const cands = candidates(o.raw, o.messages, o.max ?? (o.big ? 90 : 45)).filter((cand) => !o.skip?.has(cand.at));
  const targets = o.targets ?? targetsFor(o.big);
  const dropped: Record<string, number> = {};
  const drop = (why: string) => (dropped[why] = (dropped[why] ?? 0) + 1);
  if (!cands.length) return { questions: [], drafted: 0, dropped: { "no line with an owner message": 1 }, candidates: 0 };
  const reply = await ask({ model: "sonnet", system: "You write careful test data. Reply with JSON only.", prompt: writePrompt(o.name, cands, targets), kind: "bank-write", tag: o.bot, timeoutMs: 600_000 });
  const drafted = (jsonOf<{ questions?: Drafted[] }>(reply.text)?.questions ?? []).filter((d) => d && typeof d.question === "string");
  const byRef = new Map(cands.map((cand) => [cand.ref, cand]));
  const byMsg = new Map(o.messages.map((msg) => [msg.id, msg]));
  const lines = o.raw.split("\n");
  // code checks first: the line and message ids must exist, and the line's message must be one shown under it (or any owner message for unknown)
  const checked = drafted.filter((d) => {
    const stratum = d.stratum;
    if (!["fact", "rule", "correction", "history", "unknown"].includes(stratum)) return drop("bad stratum"), false;
    const msg = byMsg.get(String(d.msg));
    if (!msg) return drop("message id not in the bot's threads"), false;
    if (stratum === "unknown") return d.line === null || d.line === undefined || d.line === "null" ? true : (drop("unknown with a line"), false);
    const cand = byRef.get(String(d.line));
    if (!cand) return drop("line ref not a candidate"), false;
    if (!cand.msgs.some((m) => m.id === msg.id)) return drop("message not shown under its line"), false;
    if (!d.expected?.trim()) return drop("no expected answer"), false;
    return true;
  });
  const items = checked.map((d) => ({ d, line: d.line && byRef.get(String(d.line)) ? byRef.get(String(d.line))!.text : null, msg: byMsg.get(String(d.msg))!.text }));
  const audit = await ask({ model: "sonnet", system: "You audit test data strictly. Reply with JSON only.", prompt: auditPrompt(o.name, o.raw, items), kind: "bank-audit", tag: o.bot, timeoutMs: 600_000 });
  const verdicts = jsonOf<Record<string, string>>(audit.text) ?? {};
  const kept = items.filter((_, index) => {
    const verdict = String(verdicts[`Q${index + 1}`] ?? "");
    if (verdict.toLowerCase().startsWith("keep")) return true;
    drop(`audit: ${verdict ? "dropped" : "no verdict"}`);
    return false;
  });
  // fill each stratum up to its target, in draft order
  const want = { ...targets };
  const chosen = kept.filter(({ d }) => (want[d.stratum] > 0 ? (want[d.stratum]--, true) : (drop("over the stratum target"), false)));
  const ordered = chosen
    .map(({ d }) => {
      const cand = d.line ? byRef.get(String(d.line)) : undefined;
      const msg = byMsg.get(String(d.msg))!;
      const id = `${o.bot.slice(0, 8)}-${sha(`${d.line}\0${msg.id}\0${d.question}`).slice(0, 8)}`;
      return {
        id,
        bot: o.bot,
        stratum: d.stratum,
        question: d.question.trim(),
        expected: d.expected.trim(),
        wrong: String(d.wrong ?? "").trim(),
        atoms: (d.atoms ?? []).map(String).slice(0, 3),
        evidence: cand ? [{ file: "MEMORY.md", at: cand.at, text: lines[cand.at]!.replace(/\r$/, ""), sha: sha(lines[cand.at]!.replace(/\r$/, "")) }] : [],
        msg: { id: msg.id, sha: sha(msg.text), verbatim: Boolean(d.verbatim) },
        half: "G" as "G" | "H",
      } satisfies Question;
    })
    .sort((a, b) => (sha(a.id) < sha(b.id) ? -1 : 1));
  // the gate sees half G only; half H is sealed for scoring, so "0 lost" cannot pass by construction (DREAM-REVIEW-OPUS)
  splitHalves(ordered);
  return { questions: ordered, drafted: drafted.length, dropped, candidates: cands.length };
}
