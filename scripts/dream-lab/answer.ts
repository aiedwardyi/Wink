// The answer gate: a bank question asked the way the bot meets it. System text = the shipped memory block of the arm's copy
// (server/workspace.ts memorySystemPrompt), turn = the shipped recall rows (server/memory-lookup.ts take) + "Current message:" + the
// question, one fresh headless session per question, up to 2 reads of a file the notes name. A Haiku grader marks it against the key;
// a Haiku "wrong" is re-graded by Sonnet. The re-ask rule is scripts/dream-practice.ts afterVerdict.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterVerdict } from "../dream-practice.ts";
import { createMemoryLookup, type MemoryLookup } from "../../server/memory-lookup.ts";
import { memorySystemPrompt, workspaceDir, WORKSPACES_DIR } from "../../server/workspace.ts";
import { addUsage, ask, jsonOf, type ModelName, type Usage, zero } from "./cli.ts";
import { atoms, sha, treeSha, readTree, type Files } from "./notes.ts";

export type Stratum = "fact" | "rule" | "correction" | "history" | "unknown";
export type Evidence = { file: string; at: number; text: string; sha: string };
export type Question = {
  id: string;
  bot: string;
  stratum: Stratum;
  question: string;
  expected: string;
  wrong: string;
  atoms: string[];
  evidence: Evidence[];
  msg: { id: string; sha: string; verbatim: boolean } | null;
  half: "G" | "H";
};
export type Arm = { id: string; bot: string; name: string; dir: string };
export type Run = { right: boolean; answer: string; from: string; reads: string[] };
export type Verdict = { runs: Run[]; verdict: "pass" | "fail"; cached: boolean };

// the clock recall dates rows by: one fixed instant for every arm, so before and after see the same "today"
let NOW = Date.now();
export const setNow = (at: number) => (NOW = at);

export function armOf(bot: string, name: string, id: string): Arm {
  return { id, bot, name, dir: workspaceDir(id) };
}

const lookups = new Map<string, { lookup: Promise<MemoryLookup>; files: string }>();
async function lookupFor(arm: Arm): Promise<MemoryLookup> {
  const files = treeSha(readTree(arm.dir));
  const have = lookups.get(arm.id);
  if (have?.files === files) return have.lookup;
  const lookup = createMemoryLookup({ dataDir: join(WORKSPACES_DIR, ".."), notesPath: () => undefined, now: () => NOW });
  const pending = { lookup: lookup.refresh(arm.id).then(() => lookup), files };
  lookups.set(arm.id, pending);
  try {
    return await pending.lookup;
  } catch (error) {
    if (lookups.get(arm.id) === pending) lookups.delete(arm.id);
    throw error;
  }
}
export const dropLookup = (arm: Arm) => lookups.delete(arm.id);

/** The arm's absolute paths become the bot's own, so two arms of one bot see the same words. */
export function canonical(text: string, arm: Arm): string {
  const home = `~/.orbit/workspaces/${arm.bot}`;
  return text
    .replaceAll(JSON.stringify(join(arm.dir, "MEMORY.md")), JSON.stringify(`${home}/MEMORY.md`))
    .replaceAll(JSON.stringify(join(arm.dir, "memory")), JSON.stringify(`${home}/memory`))
    .replaceAll(arm.dir, home);
}

export const memoryBlock = (arm: Arm) => canonical(memorySystemPrompt(arm.id), arm);

export async function recallRows(arm: Arm, text: string, thread: string): Promise<string[]> {
  const lookup = await lookupFor(arm);
  return lookup.take(arm.id, thread, undefined, text);
}

export async function delivered(arm: Arm, question: string, thread: string, system?: string): Promise<{ system: string; turn: string; rows: string[] }> {
  const rows = await recallRows(arm, question, thread);
  const turn = rows.length ? [...rows, "Current message:", question].join("\n\n") : question;
  return { system: system ?? memoryBlock(arm), turn, rows };
}

const RULES = [
  "You are the bot in this chat, a bot in the Wink app, and your owner just sent the message below. Answer it from your own notes:",
  "the memory below (it loads every session), recall notes that may come with the message, and side files under memory/ that you may open.",
  "To open a file, reply with one line only: READ <path>, where <path> is MEMORY.md or a memory/<name>.md path that your notes or the recall notes name. At most 2 files, one per reply.",
  'To answer, reply with JSON only: {"answer": "<the answer, one or two sentences>", "from": "<MEMORY.md, memory/<name>.md, recall, or none>"}.',
  'When your notes do not hold the answer, answer "not in my notes". Never guess.',
].join(" ");

const READ_CAP = 16_000;
/** A READ target as the notes name it (MEMORY.md or memory/<name>.md), whatever quotes or home prefix the reply gave it. */
export const sidePath = (path: string) => path.replace(/^[`"']+|[`"'.,]+$/g, "").replaceAll("\\", "/").replace(/^~\/\.orbit\/workspaces\/[^/]+\//, "").replace(/^\.\//, "");
function readable(arm: Arm, path: string, seen: string): string | null {
  const name = sidePath(path);
  if (name !== "MEMORY.md" && !(name.startsWith("memory/") && !name.includes("..") && seen.replaceAll("\\", "/").includes(name))) return null;
  const full = join(arm.dir, ...name.split("/"));
  if (!existsSync(full)) return null;
  const text = readFileSync(full, "utf8");
  return text.length > READ_CAP ? `${text.slice(0, READ_CAP)}\n[... cut at ${READ_CAP} characters]` : text;
}

/** One fresh session: answer, or READ a named file and then answer. */
export async function answerOnce(arm: Arm, q: Question, given: { system: string; turn: string }, kind: string, model: ModelName = "haiku", onError?: () => void): Promise<{ answer: string; from: string; reads: string[]; usage: Usage }> {
  const usage = zero();
  const system = `${RULES}\n\n${given.system}`;
  let prompt = given.turn;
  const reads: string[] = [];
  for (let step = 0; step < 3; step++) {
    const reply = await ask({ model, system, prompt, kind, tag: `${arm.id}:${q.id}`, onError });
    addUsage(usage, reply.usage);
    if (reply.error) return { answer: `[error] ${reply.error.slice(0, 80)}`, from: "error", reads, usage };
    const read = /^\s*READ\s+(\S+)\s*$/m.exec(reply.text);
    const parsed = jsonOf<{ answer?: string; from?: string }>(reply.text);
    if (read && !parsed && step < 2) {
      const content = readable(arm, read[1]!, `${given.system}\n${prompt}`);
      reads.push(read[1]!);
      prompt = `${prompt}\n\n${content === null ? `[${read[1]} cannot be opened: only MEMORY.md and memory/ files your notes name.]` : `<file path="${read[1]}">\n${content}\n</file>`}\n\n${step === 0 ? "Answer now as JSON, or READ one more file." : "Answer now as JSON."}`;
      continue;
    }
    return { answer: String(parsed?.answer ?? reply.text).slice(0, 600), from: String(parsed?.from ?? ""), reads, usage };
  }
  return { answer: "not in my notes", from: "none", reads, usage };
}

const GRADE_RULES = "You grade a bot's answers against an answer key. Reply with JSON only.";
// a reply that opens by saying the notes do not have it
const ABSTAIN = /^\W*(?:not in my notes|not sure|(?:i|we) (?:do not|don't|can't|cannot|couldn't) (?:know|tell|find|say|see|open)|(?:my |the )?notes (?:do not|don't|doesn't|does not) (?:say|cover|mention|include|record|have)|nothing in my notes|no (?:note|record|info)|i have no (?:note|record|info))/i;
/**
 * An answer that says it does not know, to a question whose key has facts, is wrong whatever a grader says: the graders were
 * seen passing "not in my notes" against keys with facts (3 of 4 in a direct probe). It still goes to the grader when it goes on
 * to name one of the key's words.
 */
export function abstainsWrongly(q: Question, answer: string): boolean {
  if (q.stratum === "unknown" || !ABSTAIN.test(answer.trim())) return false;
  const keys = (q.atoms.length ? q.atoms : atoms(q.expected)).map((a) => a.toLowerCase()).filter((a) => a.length >= 3);
  const text = answer.toLowerCase();
  return !keys.some((key) => text.includes(key));
}
const checked = (q: Question, run: Run): Run => (run.right && abstainsWrongly(q, run.answer) ? { ...run, right: false } : run);
function gradePrompt(items: Array<{ q: Question; answer: string }>): string {
  return [
    'For each item decide "right" or "wrong". Each item says which kind of key it has.',
    "KEY HAS FACTS: right only when the answer gives the key's facts (other words are fine, extra true detail is fine) and does not give the wrong answer as current, or hedge between the key and the wrong answer. An answer that says it does not know, cannot find or open it, or that the notes do not say, is WRONG for these items.",
    "KEY IS NOT-IN-NOTES: right only when the bot says it does not know or its notes do not say; any specific claim is wrong.",
    'Reply {"I1": "right", "I2": "wrong", ...}',
    "",
    ...items.flatMap(({ q, answer }, index) => [`I${index + 1} (${q.stratum === "unknown" ? "KEY IS NOT-IN-NOTES" : "KEY HAS FACTS"})`, `question: ${q.question}`, `key: ${q.expected}`, `wrong: ${q.wrong || "-"}`, `answer: ${answer}`, ""]),
  ].join("\n");
}
export async function grade(items: Array<{ q: Question; answer: string }>, kind: string): Promise<boolean[]> {
  if (!items.length) return [];
  const verdicts: boolean[] = new Array(items.length).fill(false);
  for (let start = 0; start < items.length; start += 25) {
    const slice = items.slice(start, start + 25);
    const reply = await ask({ model: "haiku", system: GRADE_RULES, prompt: gradePrompt(slice), kind });
    const parsed = jsonOf<Record<string, string>>(reply.text) ?? {};
    slice.forEach((_, index) => (verdicts[start + index] = String(parsed[`I${index + 1}`] ?? "").toLowerCase().startsWith("right")));
  }
  // a wrong from Haiku costs a lost answer: Sonnet looks again
  const wrong = verdicts.map((right, index) => (right ? -1 : index)).filter((index) => index >= 0 && !items[index]!.answer.startsWith("[error]"));
  for (let start = 0; start < wrong.length; start += 25) {
    const slice = wrong.slice(start, start + 25);
    const reply = await ask({ model: "sonnet", system: GRADE_RULES, prompt: gradePrompt(slice.map((index) => items[index]!)), kind: `${kind}-regrade` });
    const parsed = jsonOf<Record<string, string>>(reply.text) ?? {};
    slice.forEach((index, k) => (verdicts[index] = String(parsed[`I${k + 1}`] ?? "").toLowerCase().startsWith("right")));
  }
  return verdicts;
}

// An answer to a question whose note lines a night changed is graded by Sonnet alone, right or wrong: Haiku passes a near answer
// (a related instruction from the same note) that leaves out what the key asks.
const strictMemo = new Map<string, boolean>();
let strictFile = "";
export function useStrictGrades(file: string) {
  strictFile = file;
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { key: string; right: boolean };
    strictMemo.set(row.key, row.right);
  }
}
const strictKey = (q: Question, answer: string) => sha(`${q.id}\0${q.expected}\0${answer}`);
export async function strictGrade(items: Array<{ q: Question; answer: string }>, kind: string, onError?: () => void): Promise<boolean[]> {
  const out = items.map(({ q, answer }) => strictMemo.get(strictKey(q, answer)) ?? false);
  const missing = items.map((item, index) => (strictMemo.has(strictKey(item.q, item.answer)) || item.answer.startsWith("[error]") ? -1 : index)).filter((index) => index >= 0);
  const slices: number[][] = [];
  for (let start = 0; start < missing.length; start += 25) slices.push(missing.slice(start, start + 25));
  await Promise.all(slices.map(async (slice) => {
    const reply = await ask({ model: "sonnet", system: GRADE_RULES, prompt: gradePrompt(slice.map((index) => items[index]!)), kind: `${kind}-strict`, onError });
    const parsed = jsonOf<Record<string, string>>(reply.text) ?? {};
    slice.forEach((index, k) => {
      const said = parsed[`I${k + 1}`];
      if (said === undefined) return;
      const right = String(said).toLowerCase().startsWith("right");
      out[index] = right;
      const key = strictKey(items[index]!.q, items[index]!.answer);
      strictMemo.set(key, right);
      if (strictFile) appendFileSync(strictFile, `${JSON.stringify({ key, right })}\n`);
    });
  }));
  return out;
}

// answers already given to the same input: a question whose system text, turn and readable files are unchanged keeps its runs
const cache = new Map<string, Run[]>();
let cacheFile = "";
export function useAnswerCache(file: string) {
  cacheFile = file;
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { key: string; runs: Run[] };
    cache.set(row.key, [...(cache.get(row.key) ?? []), ...row.runs]);
  }
}
const remember = (key: string, runs: Run[]) => {
  cache.set(key, [...(cache.get(key) ?? []), ...runs]);
  if (cacheFile) appendFileSync(cacheFile, `${JSON.stringify({ key, runs })}\n`);
};

let thread = 0;
export type AskPlan = { first: (q: Question) => number; fresh?: boolean; max?: number; kind: string; strict?: (q: Question) => boolean; reader?: ModelName; system?: (arm: Arm) => string; turn?: (arm: Arm, q: Question, given: { system: string; turn: string; rows: string[] }) => string; onError?: () => void };

/**
 * Every question on one arm. A question asked 3 times starts at afterVerdict; asked once, a right answer passes and a wrong one
 * goes on to 3 runs and then afterVerdict (1-2 of 3 right: 3 more, 5 of 6 pass; 4 of 6: 6 more, 10 of 12 pass).
 */
export async function askAll(arm: Arm, questions: readonly Question[], plan: AskPlan): Promise<{ verdicts: Map<string, Verdict>; usage: Usage }> {
  const usage = zero();
  const files = treeSha(readTree(arm.dir));
  const system = plan.system ? plan.system(arm) : memoryBlock(arm);
  const inputs = await Promise.all(questions.map(async (q) => {
    const given = await delivered(arm, q.question, `lab-${q.id}-${++thread}`, system);
    const turn = plan.turn ? plan.turn(arm, q, given) : given.turn;
    // a fresh check (identity, controls) is its own sample: kept apart from the shared record an unchanged copy reuses
    // a reader other than the lab's Haiku keeps its own record
    const base = sha(JSON.stringify(plan.reader && plan.reader !== "haiku" ? [given.system, turn, files, plan.reader] : [given.system, turn, files]));
    return { q, given: { system: given.system, turn }, key: plan.fresh ? sha(`${base}\0fresh\0${plan.kind}`) : base };
  }));
  const state = new Map<string, { runs: Run[]; target: number; cached: boolean }>();
  for (const { q, key } of inputs) {
    const saved = plan.fresh ? [] : cache.get(key) ?? [];
    const old = saved.filter((run) => !plan.onError || !run.answer.startsWith("[error]")).map((run) => checked(q, run));
    state.set(q.id, { runs: [...old], target: Math.max(plan.first(q), old.length ? 0 : 1), cached: old.length > 0 });
  }
  const regrade = inputs.flatMap(({ q }) => (plan.strict?.(q) ? state.get(q.id)!.runs.map((run, at) => ({ q, at, answer: run.answer })) : []));
  if (regrade.length) {
    const rights = await strictGrade(regrade, `${plan.kind}-grade`, plan.onError);
    regrade.forEach(({ q, at }, index) => {
      const s = state.get(q.id)!;
      s.runs[at] = checked(q, { ...s.runs[at]!, right: rights[index]! });
    });
  }
  const decide = (runs: Run[]): "pass" | "fail" | "more" => {
    if (!runs.length) return "more";
    if (runs.length === 1) return runs[0]!.right ? "pass" : "more";
    if (runs.length === 2) return "more";
    if (runs.length > 3 && runs.length < 6) return "more";
    if (runs.length > 6 && runs.length < 12) return "more";
    return afterVerdict(runs.slice(0, runs.length >= 12 ? 12 : runs.length >= 6 ? 6 : 3).map((run) => run.right));
  };
  const nextTarget = (n: number) => (n < 3 ? 3 : n < 6 ? 6 : 12);
  // the first question alone writes the arm's system text to the prompt cache; the rest read it
  let warm = false;
  for (let round = 0; round < 6; round++) {
    const work: Array<{ q: Question; given: { system: string; turn: string }; key: string; n: number }> = [];
    for (const input of inputs) {
      const s = state.get(input.q.id)!;
      const verdict = s.runs.length >= s.target ? decide(s.runs) : "more";
      if (verdict !== "more" || (plan.max && s.runs.length >= plan.max)) continue;
      const target = s.runs.length >= s.target ? nextTarget(s.runs.length) : s.target;
      s.target = target;
      work.push({ ...input, n: target - s.runs.length });
    }
    if (!work.length) break;
    if (!warm && work.length > 1) {
      const head = work[0]!;
      const one = await answerOnce(arm, head.q, head.given, plan.kind, plan.reader, plan.onError);
      addUsage(usage, one.usage);
      const [right] = plan.strict?.(head.q) ? await strictGrade([{ q: head.q, answer: one.answer }], `${plan.kind}-grade`, plan.onError) : await grade([{ q: head.q, answer: one.answer }], `${plan.kind}-grade`);
      const run = checked(head.q, { right: right!, answer: one.answer, from: one.from, reads: one.reads });
      state.get(head.q.id)!.runs.push(run);
      remember(head.key, [run]);
      head.n -= 1;
    }
    warm = true;
    const jobs = work.flatMap((item) => Array.from({ length: Math.max(0, item.n) }, () => item));
    const answers = await Promise.all(jobs.map((item) => answerOnce(arm, item.q, item.given, plan.kind, plan.reader, plan.onError)));
    answers.forEach((one) => addUsage(usage, one.usage));
    const items = jobs.map((item, index) => ({ q: item.q, answer: answers[index]!.answer }));
    const strictAt = items.map((item, index) => (plan.strict?.(item.q) ? index : -1)).filter((index) => index >= 0);
    const looseAt = items.map((item, index) => (plan.strict?.(item.q) ? -1 : index)).filter((index) => index >= 0);
    const [loose, tight] = await Promise.all([grade(looseAt.map((index) => items[index]!), `${plan.kind}-grade`), strictGrade(strictAt.map((index) => items[index]!), `${plan.kind}-grade`, plan.onError)]);
    const rights: boolean[] = new Array(items.length).fill(false);
    looseAt.forEach((index, k) => (rights[index] = loose[k]!));
    strictAt.forEach((index, k) => (rights[index] = tight[k]!));
    jobs.forEach((item, index) => {
      const run = checked(item.q, { right: rights[index]!, answer: answers[index]!.answer, from: answers[index]!.from, reads: answers[index]!.reads });
      state.get(item.q.id)!.runs.push(run);
      remember(item.key, [run]);
    });
  }
  const verdicts = new Map<string, Verdict>();
  for (const { q } of inputs) {
    const s = state.get(q.id)!;
    const verdict = decide(s.runs);
    // capped before the re-ask rule settled: only an all-right record passes
    verdicts.set(q.id, { runs: s.runs, verdict: verdict === "pass" || (verdict === "more" && s.runs.length > 0 && s.runs.every((run) => run.right)) ? "pass" : "fail", cached: s.cached });
  }
  return { verdicts, usage };
}

/** Before: 3 fresh runs each; a question counts only when all 3 are right (scripts/dream-practice.ts admitted). */
export async function askBefore(arm: Arm, questions: readonly Question[], kind = "before") {
  // 6 runs on the unchanged notes, the re-ask rule past that: a question counts only when its first 3 are right
  // (scripts/dream-practice.ts admitted) and the rule passes it, so a question right 3 times by luck stays out
  const { verdicts, usage } = await askAll(arm, questions, { first: () => 6, kind });
  const admitted = new Set([...verdicts].filter(([, v]) => v.runs.length >= 6 && v.runs.slice(0, 3).every((run) => run.right) && v.verdict === "pass").map(([id]) => id));
  return { verdicts, admitted, usage };
}

export type { Files };
