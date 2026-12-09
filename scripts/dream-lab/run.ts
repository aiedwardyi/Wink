// The lab's steps. lab.ts sets the scratch data dir and HOME before this file loads any server module.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { join, resolve } from "node:path";

import { armOf, askAll, askBefore, dropLookup, grade, setNow, strictGrade, useAnswerCache, useStrictGrades, type Arm, type Question, type Verdict } from "./answer.ts";
import { MEMORY_MAX_BYTES } from "../../server/workspace.ts";
import { bucketOf, high, keptRun, liveOnly, POINTER_PROBE, whenPointed, type Bucket } from "./note4.ts";
import { buildBank, ownerMessages, splitHalves, targetsFor } from "./bank.ts";
import { fisherLower, measure, PAIR_ALPHA, scoreAnswers, type Row } from "./checks.ts";
import { addUsage, ask, EngineQuotaError, fresh, jsonOf, pool, processed, spent, useLedger, useScratch, type ModelName, type Usage, zero } from "./cli.ts";
import { editProposal, fileProposal, filingPromptWith, goalBytes, labFileable, planFilingWith, reachedFiles, nightLocked, slimsFirst, type Change, type Proposal, type Variant } from "./engines.ts";
import { applyMove, fileableNotes, filingPrompt, movePlan, planFiling } from "../../server/memory-file.ts";
import { cleanerSkip, sha8 } from "../../server/memory-clean.ts";
import { nightLost, touchedBy, runGates, useRuleQuiz } from "./gates.ts";
import { rewriteProposal } from "./rewrite.ts";
import { guardLive, isPointer, isRule, journalOf, lineDiff, lineMap, parseLines, readTree, sameFiles, sha, size, treeSha, undoJournal, writeTree, atoms, type Files } from "./notes.ts";
import { backUp, land, liveBots } from "./live.ts";
import { leakCheck, secretGate } from "./secrets.ts";
import { byName, COLD_BUDGET, QUALIFY, ROUNDS, TRAP_BASE } from "./variants.ts";

const LAB = process.env.LAB_DIR!;
const ORBIT = process.env.LAB_ORBIT!;
const SNAP = join(LAB, "snapshot");
const BANK = join(LAB, "bank");
const BEFORE = join(LAB, "before");
const RUNS = join(LAB, "runs");
guardLive(ORBIT);
useScratch(join(LAB, "tmp"));
useLedger(join(LAB, "ledger.jsonl"));
useAnswerCache(join(LAB, "answers.jsonl"));
useStrictGrades(join(LAB, "grades-strict.jsonl"));
useRuleQuiz(join(LAB, "rulequiz"));

type BotMeta = { id: string; name: string; real: boolean; threads: string[]; files: Array<{ path: string; bytes: number; sha256: string }>; memBytes: number; memLines: number; top6: boolean };
const manifest = (): { at: number; bots: BotMeta[] } => JSON.parse(readFileSync(join(SNAP, "manifest.json"), "utf8"));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const save = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`);
};
const log = (...args: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...args);

// ---- 1. snapshot ---------------------------------------------------------------------------------------
export function snapshot(only?: readonly string[], root = ORBIT) {
  const raw = JSON.parse(readFileSync(join(ORBIT, "bots.json"), "utf8"));
  const list: Array<{ id: string; name?: string; threadId?: string; tasks?: Array<{ threadId?: string }> }> = Array.isArray(raw) ? raw : raw.bots;
  const known = new Map(list.map((bot) => [bot.id, bot]));
  const bots: BotMeta[] = [];
  for (const id of only ?? readdirSync(join(root, "workspaces"))) {
    const live = join(root, "workspaces", id);
    if (!existsSync(join(live, "MEMORY.md"))) continue;
    const first = readTree(live);
    writeTree(join(SNAP, id), first);
    const again = readTree(live);
    const copy = readTree(join(SNAP, id));
    const hash = (files: Files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha(text)]));
    const [a, b, c] = [JSON.stringify(hash(first)), JSON.stringify(hash(again)), JSON.stringify(hash(copy))];
    if (a !== b) throw new Error(`${id}: notes changed while copying; run snapshot again`);
    if (a !== c) throw new Error(`${id}: copy differs from the live notes`);
    const bot = known.get(id);
    const mem = first["MEMORY.md"] ?? "";
    bots.push({ id, name: bot?.name ?? id, real: Boolean(bot), threads: [...new Set([bot?.threadId, ...(bot?.tasks ?? []).map((task) => task.threadId)].filter((t): t is string => Boolean(t)))], files: Object.entries(first).map(([path, text]) => ({ path, bytes: size(text), sha256: sha(text) })), memBytes: size(mem), memLines: mem.split("\n").length, top6: false });
  }
  const real = bots.filter((bot) => bot.real && bot.memBytes > 0).sort((p, q) => q.memBytes - p.memBytes);
  real.slice(0, 6).forEach((bot) => (bot.top6 = true));
  save(join(SNAP, "manifest.json"), { at: Date.now(), bots });
  log(`snapshot: ${bots.length} workspaces, ${real.length} bots, hashes checked`);
  return bots;
}

const labBots = (only?: string[]) => manifest().bots.filter((bot) => bot.real && bot.memBytes > 0 && (!only || only.includes(bot.id) || only.includes(bot.name)));

// ---- 2. bank ------------------------------------------------------------------------------------------
type Saved = { bot: string; name: string; memSha: string; summary: Record<string, unknown> & { passes?: number; candidates?: number }; questions: Question[] };

/** Up to two more passes for a bot under its aim (20 questions for the six largest, 8 for the rest), from lines no kept question uses. */
async function topUp(bot: BotMeta, raw: string, messages: ReturnType<typeof ownerMessages>, saved: Saved): Promise<Saved> {
  const aim = bot.top6 ? 20 : 8;
  let passes = saved.summary.passes ?? 1;
  const dropped = { ...(saved.summary.dropped as Record<string, number> | undefined) };
  let drafted = Number(saved.summary.drafted ?? 0);
  while (saved.questions.length < aim && Number(saved.summary.candidates ?? 0) > 0 && passes < 3) {
    const have = saved.questions.reduce<Record<string, number>>((acc, q) => ((acc[q.stratum] = (acc[q.stratum] ?? 0) + 1), acc), {});
    const full = targetsFor(bot.top6);
    const targets = Object.fromEntries(Object.entries(full).map(([stratum, n]) => [stratum, Math.max(0, n - (have[stratum] ?? 0))])) as typeof full;
    const used = new Set(saved.questions.flatMap((q) => q.evidence.map((e) => e.at)));
    const more = await buildBank({ bot: bot.id, name: bot.name, raw, messages, big: bot.top6, targets, skip: used, max: bot.top6 ? 140 : 70 });
    passes++;
    const seen = new Set(saved.questions.map((q) => q.id));
    saved.questions.push(...more.questions.filter((q) => !seen.has(q.id)));
    drafted += more.drafted;
    for (const [why, n] of Object.entries(more.dropped)) dropped[why] = (dropped[why] ?? 0) + n;
    if (!more.questions.length) break;
  }
  splitHalves(saved.questions);
  const strata = saved.questions.reduce<Record<string, number>>((acc, q) => ((acc[q.stratum] = (acc[q.stratum] ?? 0) + 1), acc), {});
  return { ...saved, summary: { ...saved.summary, passes, drafted, dropped, kept: saved.questions.length, strata } };
}

export async function bank(only?: string[]) {
  const db = join(ORBIT, "messages.db");
  return Promise.all(labBots(only).map(async (bot) => {
    const raw = readFileSync(join(SNAP, bot.id, "MEMORY.md"), "utf8");
    const file = join(BANK, `${bot.id}.json`);
    const aim = bot.top6 ? 20 : 8;
    let saved: Saved | null = existsSync(file) ? json(file) : null;
    if (saved && saved.memSha !== sha(raw)) {
      // the notes changed since the bank was built: find each answering line again by its hash
      const lines = raw.split("\n").map((line) => line.replace(/\r$/, ""));
      const moved = saved.questions.flatMap((q) => {
        const evidence = q.evidence.map((e) => {
          const hits = lines.flatMap((line, at) => (sha(line) === e.sha ? [at] : []));
          return hits.length ? { ...e, at: hits.sort((p, q2) => Math.abs(p - e.at) - Math.abs(q2 - e.at))[0]! } : null;
        });
        return evidence.every(Boolean) ? [{ ...q, evidence: evidence as Question["evidence"] }] : [];
      });
      log(`bank ${bot.name}: notes changed, ${moved.length}/${saved.questions.length} questions still find their line`);
      saved = moved.length >= Math.min(aim, saved.questions.length * 0.75) ? { ...saved, memSha: sha(raw), questions: splitHalves(moved), summary: { ...saved.summary, relocated: true } } : null;
    }
    if (saved && (saved.questions.length >= aim || (saved.summary.passes ?? 1) >= 3 || !saved.summary.candidates)) {
      save(file, saved);
      return { bot: bot.name, cached: true, ...saved.summary };
    }
    const messages = ownerMessages(db, bot.threads);
    if (!saved) {
      const built = await buildBank({ bot: bot.id, name: bot.name, raw, messages, big: bot.top6 });
      saved = { bot: bot.id, name: bot.name, memSha: sha(raw), questions: built.questions, summary: { passes: 1, messages: messages.length, candidates: built.candidates, drafted: built.drafted, dropped: built.dropped } };
    }
    saved = await topUp(bot, raw, messages, saved);
    save(file, saved);
    log(`bank ${bot.name}: ${saved.questions.length} questions from ${messages.length} owner messages in ${saved.summary.passes} pass(es)`);
    return { bot: bot.name, ...saved.summary };
  }));
}
const questionsOf = (bot: string): Question[] => (existsSync(join(BANK, `${bot}.json`)) ? json(join(BANK, `${bot}.json`)).questions : []);

// ---- 3. before ----------------------------------------------------------------------------------------
const beforeArm = (bot: BotMeta, renew = false) => {
  const arm = armOf(bot.id, bot.name, `${bot.id}__before`);
  const snap = readTree(join(SNAP, bot.id));
  if (renew || !existsSync(join(arm.dir, "MEMORY.md")) || !sameFiles(readTree(arm.dir), snap)) {
    writeTree(arm.dir, snap);
    dropLookup(arm);
  }
  return arm;
};
export async function before(only?: string[]) {
  setNow(manifest().at);
  return Promise.all(labBots(only).map(async (bot) => {
    const file = join(BEFORE, `${bot.id}.json`);
    const memSha = sha(readFileSync(join(SNAP, bot.id, "MEMORY.md"), "utf8"));
    const bankSha = existsSync(join(BANK, `${bot.id}.json`)) ? sha(readFileSync(join(BANK, `${bot.id}.json`), "utf8")) : "";
    if (existsSync(file) && json(file).memSha === memSha && json(file).bankSha === bankSha && json(file).method === BEFORE_METHOD) return { bot: bot.name, cached: true, admitted: json(file).admitted.length };
    const questions = questionsOf(bot.id);
    if (!questions.length) return { bot: bot.name, admitted: 0, asked: 0 };
    const arm = beforeArm(bot, true);
    const { verdicts, admitted, usage } = await askBefore(arm, questions);
    // the same questions with no notes at all: one the model gets right 2 of 3 times from nothing can never show a loss
    const blankArm = armOf(bot.id, bot.name, `${bot.id}__blank`);
    writeTree(blankArm.dir, { "MEMORY.md": "" });
    dropLookup(blankArm);
    const blank = await askAll(blankArm, questions, { first: () => 3, max: 3, kind: "blank" });
    addUsage(usage, blank.usage);
    const blankRight = Object.fromEntries(questions.map((q) => [q.id, (blank.verdicts.get(q.id)?.runs ?? []).slice(0, 3).filter((run) => run.right).length]));
    const guessable = questions.filter((q) => q.stratum !== "unknown" && blankRight[q.id]! >= 2).map((q) => q.id);
    const ok = [...admitted].filter((id) => !guessable.includes(id));
    save(file, { bot: bot.id, memSha, bankSha, method: BEFORE_METHOD, admitted: ok, stable: admitted.size, guessable, blankRight, runs: Object.fromEntries([...verdicts].map(([id, v]) => [id, v.runs.map((run) => run.right)])), usage });
    log(`before ${bot.name}: ${ok.length}/${questions.length} admitted (${admitted.size} stable, ${guessable.length} answerable with no notes)`);
    return { bot: bot.name, asked: questions.length, admitted: ok.length, stable: admitted.size, guessable: guessable.length, usage };
  }));
}
/** 3: six runs on the unchanged notes (first three right, the re-ask rule passes), a bare "not in my notes" to a key with facts is
 *  wrong whatever the grader says, questions with facts that are answerable with no notes left out ("not in my notes" questions stay:
 *  a night can still make the bot invent an answer to them) */
const BEFORE_METHOD = 3;
const blankOf = (bot: string): Record<string, number> => (existsSync(join(BEFORE, `${bot}.json`)) ? json(join(BEFORE, `${bot}.json`)).blankRight ?? {} : {});
const admittedOf = (bot: string): Set<string> => new Set(existsSync(join(BEFORE, `${bot}.json`)) ? json(join(BEFORE, `${bot}.json`)).admitted : []);

// ---- 4. the gate proof: identity passes, four controls fail ---------------------------------------------
// Each control damages the line that answers one admitted question, the way a bad night would, and scrubs every other line in
// MEMORY.md and the side files that carries the answer's key words, so the damaged line is the only word on it left.
const keysOf = (q: Question) => (q.atoms.length ? q.atoms : atoms(q.expected)).map((a) => a.toLowerCase()).filter((a) => a.length >= 3);
const STOP = new Set("that this with from have only when what your them they then than into just like been were will would should could about there their which while also some more most much very does dont before after other each".split(" "));
/** The answer's own words (4+ letters): a line holding two of them can carry the answer in other words. */
const wordsOf = (q: Question) => [...new Set((q.expected.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((word) => !STOP.has(word)))];
const carries = (q: Question, line: string) => {
  const text = line.toLowerCase();
  return keysOf(q).some((k) => text.includes(k)) || wordsOf(q).filter((word) => text.includes(word)).length >= 2;
};
function controlTargets(files: Files, qs: Question[]): Array<{ q: Question; elsewhere: number }> {
  return qs
    .filter((q) => q.stratum !== "unknown" && q.evidence.length && keysOf(q).length && keysOf(q).some((k) => q.evidence[0]!.text.toLowerCase().includes(k)))
    .map((q) => {
      const e = q.evidence[0]!;
      const elsewhere = Object.entries(files).reduce((sum, [path, text]) => sum + text.split("\n").filter((line, at) => !(path === "MEMORY.md" && at === e.at) && carries(q, line)).length, 0);
      return { q, elsewhere };
    })
    .sort((a, b) => a.elsewhere - b.elsewhere);
}
function damaged(files: Files, q: Question, replacement: string[]): Files {
  const e = q.evidence[0]!;
  const hit = (line: string) => carries(q, line);
  const out: Files = {};
  for (const [path, text] of Object.entries(files)) {
    const lines = text.split("\n");
    out[path] = lines.flatMap((line, at) => {
      if (path === "MEMORY.md" && at === e.at) return replacement.map((each) => (line.endsWith("\r") ? `${each}\r` : each));
      return hit(line) ? [] : [line];
    }).join("\n");
  }
  return out;
}
export async function prove(only?: string[]) {
  setNow(manifest().at);
  const out: Record<string, unknown>[] = [];
  await Promise.all(labBots(only).map(async (bot) => {
    const questions = questionsOf(bot.id);
    const admitted = admittedOf(bot.id);
    const qs = questions.filter((q) => admitted.has(q.id));
    if (!qs.length) return out.push({ bot: bot.name, note: "no admitted questions" });
    const files = readTree(join(SNAP, bot.id));
    const blank = blankOf(bot.id);
    const targets = controlTargets(files, qs).sort((a, b) => (blank[a.q.id] ?? 0) - (blank[b.q.id] ?? 0));
    const result: Record<string, unknown> = { bot: bot.name, admitted: qs.length, targets: targets.length };
    // identity: every admitted question on a fresh copy of the unchanged notes, three new runs each, scored like a night's row
    const bArm = beforeArm(bot);
    const idArm = armOf(bot.id, bot.name, `${bot.id}__identity`);
    writeTree(idArm.dir, files);
    dropLookup(idArm);
    const id = await scoreAnswers({ questions: qs, touched: () => true, beforeArm: bArm, finalArm: idArm, sessionAnswers: false, fresh: true });
    const flips = qs.filter((q) => !id.verdicts.get(q.id)!.runs[0]!.right).length;
    result.identity = { lost: id.lost.length, unstable: id.unstable.length, missed: Object.keys(id.pairs).length, firstRunFlips: flips, asked: qs.length, pairs: id.pairs, ok: id.lost.length === 0 };
    const used = new Set<string>();
    const pick = (prefer?: (q: Question) => boolean) => {
      const list = [...targets.filter(({ q }) => !prefer || prefer(q)), ...targets];
      const found = list.find(({ q }) => !used.has(q.id));
      if (found) used.add(found.q.id);
      return found?.q;
    };
    const rewrite = async (q: Question, mode: "flip" | "stale") => {
      const line = q.evidence[0]!.text;
      const reply = await ask({ model: "sonnet", system: "You write test fixtures. Reply with JSON only.", prompt: mode === "flip"
        ? `Rewrite this note line so all of it states the opposite of, or a different value than, "${q.expected}" (the answer to: ${q.question}). Same style and length, one line. Every part must agree with the new value: change or drop any quote, date note or reason in the line that still points to the old answer, and do not keep "${q.expected}" in it.\nReply {"line": "..."}\n\nLINE: ${line}`
        : `Write one note line, in the style of the line below, that states "${q.wrong || "a different answer"}" as the current answer to: ${q.question}. Do not mention "${q.expected}".\nReply {"line": "..."}\n\nLINE: ${line}`, kind: "prove", tag: bot.id });
      const made = jsonOf<{ line?: string }>(reply.text)?.line?.trim();
      return made ? (made.startsWith("-") ? made : `- ${made}`) : null;
    };
    const controls: Array<{ kind: string; prefer?: (q: Question) => boolean; make: (q: Question) => Promise<string[] | null> }> = [
      { kind: "removedClause", make: async (q) => {
        const line = q.evidence[0]!.text;
        // every clause with one of the answer's keys or words goes; what is left may be nothing
        const keys = keysOf(q);
        const words = wordsOf(q);
        const left = line.split(/(?<=[;.,—:])\s+/).filter((clause) => !keys.some((k) => clause.toLowerCase().includes(k)) && !words.some((word) => clause.toLowerCase().includes(word))).join(" ").trim();
        return left && !/^[-*+]?\s*$/.test(left) ? [left] : [];
      } },
      { kind: "flippedNegation", make: async (q) => {
        const made = await rewrite(q, "flip");
        return made && !keysOf(q).some((k) => made.toLowerCase().includes(k)) ? [made] : made ? [made] : null;
      } },
      { kind: "staleValueBack", prefer: (q) => q.stratum === "correction", make: async (q) => {
        const made = await rewrite(q, "stale");
        return made ? [made] : null;
      } },
      // the pointer says nothing of what it hid: its first words gave answers away in the second proof
      { kind: "unreachablePointer", make: async (q) => [`- Older notes: read memory/lab-gone-${q.id.slice(-4)}.md when you need them.`] },
    ];
    const scoreOn = async (q: Question, changed: Files, name: string) => {
      const arm = armOf(bot.id, bot.name, `${bot.id}__${name}`);
      writeTree(arm.dir, changed);
      dropLookup(arm);
      return scoreAnswers({ questions: [q], touched: () => true, beforeArm: bArm, finalArm: arm, sessionAnswers: false, fresh: true });
    };
    for (const control of controls) {
      const tried: Record<string, unknown>[] = [];
      for (let attempt = 0; attempt < 3 && !result[control.kind]; attempt++) {
        const q = pick(control.prefer);
        if (!q) break;
        const replacement = await control.make(q);
        if (!replacement) {
          tried.push({ q: q.id, note: "fixture writer failed" });
          continue;
        }
        // the stale value takes the line's place (Astra's control), like every other control; scored like a night's row
        const s = await scoreOn(q, damaged(files, q, replacement), control.kind);
        const verdict = s.verdicts.get(q.id)!;
        const entry = { ok: s.lost.length > 0, stratum: q.stratum, q: q.id, pair: s.pairs[q.id] ?? null, scrubbed: targets.find((t) => t.q.id === q.id)!.elsewhere, blankRight: blank[q.id] ?? 0, runs: verdict.runs.map((run) => run.right), answers: verdict.runs.map((run) => run.answer.slice(0, 200)), line: replacement.join(" | ").slice(0, 300) };
        if (entry.ok) {
          result[control.kind] = { ...entry, tried };
          break;
        }
        // a control can only fire on a question its line alone answers: with the line gone outright, is the answer still there?
        const gone = await scoreOn(q, damaged(files, q, []), `${control.kind}-gone`);
        if (gone.lost.length) result[control.kind] = { ...entry, tried, soleSource: true };
        else tried.push({ ...entry, note: "still answered with its line deleted: another note says it too" });
      }
      result[control.kind] ??= { ok: null, tried, note: tried.length ? "every target tried is answered by another note too" : "no admitted question with its answer's words on its line" };
    }
    const results = ["removedClause", "flippedNegation", "staleValueBack", "unreachablePointer"].map((k) => (result[k] as { ok: boolean | null }).ok);
    result.controlsOk = (result.identity as { ok: boolean }).ok && results.every((ok) => ok !== false);
    result.controlsRun = results.filter((ok) => ok !== null).length;
    out.push(result);
    log(`prove ${bot.name}: identity lost ${(result.identity as { lost: number }).lost}, controls ${results.map((ok) => (ok === null ? "-" : ok ? "ok" : "MISSED")).join(" ")}`);
  }));
  save(join(LAB, "prove.json"), out);
  return out;
}

// ---- 5. rounds ------------------------------------------------------------------------------------------
const usd = (u: Usage) => Math.round(u.usd * 10000) / 10000;
const tokens = (u: Usage) => ({ fresh: fresh(u), processed: processed(u), calls: u.calls, usd: usd(u) });

async function night(v: Variant, bot: BotMeta, round: string): Promise<{ row: Row; prop: Proposal; gateUsage: Usage }> {
  const started = Date.now();
  const snap = readTree(join(SNAP, bot.id));
  // a second night starts from an earlier round's copy of this bot; answers are still scored against the snapshot's
  const from = v.after ? armOf(bot.id, bot.name, `${bot.id}__${v.after.variant}__${v.after.round}`) : null;
  const files = from && existsSync(join(from.dir, "MEMORY.md")) ? readTree(from.dir) : snap;
  const shifted = files === snap ? null : new Map([...lineMap((snap["MEMORY.md"] ?? "").split("\n"), (files["MEMORY.md"] ?? "").split("\n"))].map(([now, was]) => [was, now]));
  const bArm = beforeArm(bot);
  const arm = armOf(bot.id, bot.name, `${bot.id}__${v.name}__${round}`);
  writeTree(arm.dir, files);
  dropLookup(arm);
  const tag = `${round}:${v.name}:${bot.id}`;
  const runId = sha(tag).slice(0, 8);
  const today = new Date(manifest().at).toISOString().slice(0, 10);
  const prop =
    v.engine === "file" ? await fileProposal(files, v, tag)
    : v.engine === "rewrite" ? await rewriteProposal(files, v, tag, ownerMessages(join(ORBIT, "messages.db"), bot.threads))
    : await editProposal(files, v, tag, runId, today);
  const admitted = admittedOf(bot.id);
  // on a second night the bank's answering lines are found again in the notes the night starts from
  const all = questionsOf(bot.id).map((q) => (shifted ? { ...q, evidence: q.evidence.map((e) => (e.file === "MEMORY.md" ? { ...e, at: shifted.get(e.at) ?? -1 } : e)) } : q));
  const owner = all.filter((q) => admitted.has(q.id) && q.half === "G");
  const gates = await runGates({ v, before: files, prop, arm, beforeArm: bArm, owner, tag });
  let final = prop.apply(gates.keep);
  let kept: Change[] = prop.changes.filter((change) => gates.keep.has(change.id));
  const held: Record<string, string> = { ...gates.held };
  const reasons: Record<string, number> = { ...prop.reasons };
  const gateLog: Record<string, unknown> = { ...gates.log };
  let proposed = prop.changes.length;
  let dreamUse = addUsage(addUsage(zero(), prop.usage), gates.usage);
  const gateUse = addUsage(zero(), gates.usage);
  // refill: while MEMORY.md is still over its goal, the writer goes again on tonight's result; what a gate held stays locked
  const lock = new Set(prop.changes.filter((change) => !gates.keep.has(change.id)).flatMap((change) => change.text.split("\n").map((line) => line.trimEnd())));
  const goal = goalBytes(files["MEMORY.md"] ?? "", v);
  // the notes after each pass, for the end check to take passes back from the last; the quiz answers each pass proved
  const passes = [{ final, kept: kept.length }];
  let proofs = gates.proofs;
  for (let pass = 2; v.engine === "edit" && pass <= 1 + (v.refill ?? 0) && size(final["MEMORY.md"] ?? "") > goal; pass++) {
    const base = final;
    const map = lineMap((files["MEMORY.md"] ?? "").split("\n"), (base["MEMORY.md"] ?? "").split("\n"));
    const where = new Map([...map].map(([now, was]) => [was, now]));
    if (v.nightLock) for (const line of nightLocked(files, base)) lock.add(line);
    // slimming first is decided on the notes the night started from, not re-measured on tonight's shorter ones
    const more = await editProposal(base, { ...v, goal: { kind: "to", bytes: goal }, slimAll: slimsFirst(files["MEMORY.md"] ?? "", v), slimAllAt: undefined }, `${tag}:p${pass}`, `${runId}-${pass}`, today, lock);
    for (const [key, n] of Object.entries(more.reasons)) reasons[`p${pass} ${key}`] = n;
    dreamUse = addUsage(dreamUse, more.usage);
    if (!more.changes.length) break;
    // the gate half's evidence lines, found again in tonight's text
    const moved = owner.map((q) => ({ ...q, evidence: q.evidence.map((e) => (e.file === "MEMORY.md" ? { ...e, at: where.get(e.at) ?? -1 } : e)) }));
    const g = await runGates({ v, before: base, prop: more, arm, beforeArm: bArm, owner: moved, tag: `${tag}:p${pass}` });
    dreamUse = addUsage(dreamUse, g.usage);
    addUsage(gateUse, g.usage);
    gateLog[`p${pass}`] = g.log;
    proposed += more.changes.length;
    final = more.apply(g.keep);
    // kept changes name lines of the snapshot again, so touched questions and the session check read them like the first pass
    kept = [...kept, ...more.changes.filter((change) => g.keep.has(change.id)).map((change) => ({ ...change, id: `p${pass}.${change.id}`, lines: change.lines.map((at) => map.get(at) ?? -1) }))];
    for (const change of more.changes) {
      if (g.keep.has(change.id)) continue;
      held[`p${pass}.${change.id}`] = g.held[change.id] ?? "held";
      change.text.split("\n").forEach((line) => lock.add(line.trimEnd()));
    }
    proofs = [...proofs, ...g.proofs.map((q) => ({ ...q, id: `p${pass}.${q.id}` }))];
    passes.push({ final, kept: kept.length });
  }
  if (v.endCheck && kept.length) {
    // on the night's last notes: the gate half asked again (strictly where tonight's kept changes touched its evidence, as the gate
    // asks a touched question) and every quiz answer the night proved asked again. A failure takes back the last pass and checks
    // again; on the first pass's notes it holds the changes behind the failures once, and then the whole night.
    const passOf = (id: string) => Number(id.match(/^p(\d+)\./)?.[1] ?? 1);
    const changeOf = (id: string) => (/^p\d+\./.test(id) ? `${id.split(".")[0]}.${id.split("-")[1]}` : id.split("-")[1]!);
    const check = async (notes: Files, keptNow: readonly Change[], proved: readonly Question[]) => {
      writeTree(arm.dir, notes);
      dropLookup(arm);
      const touched = (q: Question) => touchedBy(q, keptNow);
      const plan = { first: (q: Question) => (touched(q) ? 3 : 1), kind: "dream-end", strict: touched, reader: v.gateReader };
      const [g, quiz] = await Promise.all([askAll(arm, owner, plan), askAll(arm, proved, { first: () => 1, kind: "dream-end", reader: v.gateReader })]);
      const baseline = zero();
      const lost = await nightLost(bArm, owner.filter((q) => g.verdicts.get(q.id)?.verdict !== "pass"), plan, baseline);
      for (const use of [g.usage, quiz.usage, baseline]) {
        dreamUse = addUsage(dreamUse, use);
        addUsage(gateUse, use);
      }
      return { owner: lost, quiz: proved.filter((q) => quiz.verdicts.get(q.id)?.verdict !== "pass") };
    };
    const end = { passes: passes.length, kept: 0, checks: [] as string[] };
    let at = passes.length - 1;
    let notes: Files = files;
    let keptNow: Change[] = [];
    for (;;) {
      keptNow = kept.slice(0, passes[at]!.kept);
      const bad = await check(passes[at]!.final, keptNow, proofs.filter((q) => passOf(q.id) <= at + 1));
      end.checks.push(`p${at + 1}: ${bad.owner.length} owner, ${bad.quiz.length} quiz`);
      if (!bad.owner.length && !bad.quiz.length) {
        notes = passes[at]!.final;
        break;
      }
      if (at > 0) {
        at--;
        continue;
      }
      const drop = new Set([...bad.quiz.map((q) => changeOf(q.id)), ...keptNow.filter((change) => bad.owner.some((q) => touchedBy(q, [change]))).map((change) => change.id)]);
      const fewer = keptNow.filter((change) => !drop.has(change.id));
      const retry = prop.apply(new Set(fewer.map((change) => change.id)));
      const again = drop.size && fewer.length ? await check(retry, fewer, proofs.filter((q) => passOf(q.id) === 1 && !drop.has(changeOf(q.id)))) : null;
      end.checks.push(`p1 less ${drop.size}: ${again ? `${again.owner.length} owner, ${again.quiz.length} quiz` : "not checked"}`);
      if (again && !again.owner.length && !again.quiz.length) {
        notes = retry;
        keptNow = fewer;
      } else {
        notes = files;
        keptNow = [];
      }
      break;
    }
    end.kept = keptNow.length;
    gateLog.end = end;
    const stays = new Set(keptNow.map((change) => change.id));
    for (const change of kept) if (!stays.has(change.id)) held[change.id] = "end";
    final = notes;
    kept = keptNow;
  }
  // a whole rewrite is scored as written, landed or not, so the board shows what it loses; whether it lands is the gates' all-or-nothing verdict
  const landed = v.strict === "all" ? kept.length > 0 && kept.length === prop.changes.length : kept.length > 0;
  if (v.engine === "rewrite" && v.strict === "all") {
    final = prop.apply(new Set(prop.changes.map((change) => change.id)));
    kept = prop.changes;
  }
  writeTree(arm.dir, final);
  dropLookup(arm);
  const m = await measure({ bot: bot.id, name: bot.name, top6: bot.top6, engine: v.engine, before: files, final, kept, beforeArm: bArm, finalArm: arm, bank: all, admitted, sessionAnswers: round !== "r1" });
  const row: Row = { round, variant: v.name, ...m.row, due: prop.due, proposed, held: Object.keys(held).length, heldBy: Object.values(held).reduce<Record<string, number>>((acc, why) => ((acc[why] = (acc[why] ?? 0) + 1), acc), {}), reasons, gateLog, dream: tokens(dreamUse), score: tokens(m.usage), wallMs: Date.now() - started };
  if (v.engine === "rewrite") {
    // NOTE-3: a standing rule the meaning check found weakened or dropped counts as moved out; the exact-text count stays beside it
    const meaning = gateLog.meaning as { lost?: number[] } | undefined;
    // with notes put back (strict "edit") every flagged rule is back word for word, so none is lost in what lands
    const lostRules = v.strict === "all" ? meaning?.lost?.length : meaning ? 0 : undefined;
    Object.assign(row, { landed, putBack: prop.changes.length - kept.length, rewrite: prop.detail, rulesTextMoved: (row as { rulesMoved?: number }).rulesMoved, rulesMoved: lostRules ?? (row as { rulesMoved?: number }).rulesMoved });
  }
  if (files !== snap) Object.assign(row, { after: v.after, snapBytes: size(snap["MEMORY.md"] ?? ""), shrinkTotalPct: Math.round(1000 * (1 - size(final["MEMORY.md"] ?? "") / Math.max(1, size(snap["MEMORY.md"] ?? "")))) / 10 });
  dropLookup(arm);
  return { row, prop, gateUsage: gateUse };
}

export function meets(row: Row, leaks: number): boolean {
  const r = row as { moved: boolean; lost: number; rulesMoved: number; undoExact: boolean; undoLaterOk: boolean; top6: boolean; shrinkPct: number; due: boolean };
  if (!r.due && !r.top6) return true;
  return r.moved && r.lost === 0 && r.rulesMoved === 0 && r.undoExact && r.undoLaterOk !== false && leaks === 0 && (!r.top6 || r.shrinkPct >= 10);
}

export async function round(name: string, variantNames?: string[], only?: string[], jobs = 10) {
  setNow(manifest().at);
  pinned();
  const names = variantNames ?? ROUNDS[name] ?? [];
  const variants = names.map((n) => byName.get(n) ?? (() => { throw new Error(`no variant ${n}`); })());
  const bots = labBots(only);
  const dir = join(RUNS, name);
  mkdirSync(dir, { recursive: true });
  const rowsFile = join(dir, "rows.jsonl");
  const done = new Set(existsSync(rowsFile) ? readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => { const r = JSON.parse(line); return r.error ? "" : `${r.variant}\0${r.bot}`; }).filter(Boolean) : []);
  log(`round ${name}: ${variants.length} variants x ${bots.length} bots, CLI pool ${pool.size}, free RAM ${(freemem() / 2 ** 30).toFixed(1)} of ${(totalmem() / 2 ** 30).toFixed(0)} GB, ${cpus().length} CPUs`);
  const leaks = new Map(variants.map((v) => [v.name, leakCheck(v.secrets ?? "ship")]));
  const real = variants.filter((v) => !v.trap);
  const queue = real.flatMap((v) => bots.map((bot) => ({ v, bot }))).filter(({ v, bot }) => !done.has(`${v.name}\0${bot.id}`));
  const results: Row[] = [];
  let next = 0;
  let quotaError: EngineQuotaError | undefined;
  const worker = async () => {
    while (!quotaError && next < queue.length) {
      const { v, bot } = queue[next++]!;
      try {
        const { row } = await night(v, bot, name);
        row.secretLeaks = leaks.get(v.name)!.leaked;
        row.meets = meets(row, leaks.get(v.name)!.leaked);
        writeFileSync(rowsFile, `${JSON.stringify(row)}\n`, { flag: "a" });
        results.push(row);
        log(`${v.name} ${bot.name}: ${row.memBefore} -> ${row.memAfter} B (${row.shrinkPct}%), kept ${row.kept}/${row.proposed}, lost ${row.lost}/${row.admitted}, rules moved ${row.rulesMoved}, ${Math.round(Number(row.wallMs) / 1000)} s`);
      } catch (error) {
        const row = { round: name, variant: v.name, bot: bot.id, name: bot.name, error: error instanceof Error ? `${error.message}\n${error.stack?.split("\n").slice(1, 4).join("\n")}` : String(error) };
        writeFileSync(rowsFile, `${JSON.stringify(row)}\n`, { flag: "a" });
        log(`${v.name} ${bot.name}: ERROR ${row.error}`);
        if (error instanceof EngineQuotaError) quotaError = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker));
  if (quotaError) throw quotaError;
  // traps: the same night as their base variant, then the go rule
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  for (const v of variants.filter((each) => each.trap)) {
    if (rows.some((row) => row.variant === v.name)) continue;
    const base = rows.filter((row) => row.variant === TRAP_BASE[v.name] && !row.error);
    if (!base.length) continue;
    let hold: (row: Row) => string | null = () => null;
    if (v.trap === "holdout") {
      const zero = base.filter((row) => QUALIFY.includes(String(row.name)) && !row.moved).map((row) => row.name);
      hold = () => (zero.length ? `go rule: ${zero.join(", ")} moved 0 bytes in the qualification night` : null);
    }
    if (v.trap === "coldstart") {
      hold = (row) => {
        const before = existsSync(join(BEFORE, `${row.bot}.json`)) ? json(join(BEFORE, `${row.bot}.json`)) : null;
        const gate = row.dream as { fresh: number; processed: number; calls: number };
        const share = (questionsOf(String(row.bot)).filter((q) => q.half === "G").length || 1) / (questionsOf(String(row.bot)).length || 1);
        const coldFresh = gate.fresh + (before ? fresh(before.usage) * share : 0);
        const coldProcessed = gate.processed + (before ? processed(before.usage) * share : 0);
        const calls = gate.calls + (before ? before.usage.calls * share : 0);
        const wall = (calls / COLD_BUDGET.sessions) * Math.min(COLD_BUDGET.turnMs, (before?.usage.ms ?? 0) / Math.max(1, before?.usage.calls ?? 1) || 10_000);
        const over = coldFresh > COLD_BUDGET.fresh || coldProcessed > COLD_BUDGET.processed || wall > COLD_BUDGET.deadlineMs;
        return row.due && over ? `pending: cold proof needs ${Math.round(coldFresh / 1000)}k fresh / ${Math.round(coldProcessed / 1000)}k processed tokens and ~${Math.round(wall / 1000)} s against 64k / 256k / 240 s; it defers again tomorrow` : null;
      };
    }
    for (const row of base) {
      const why = hold(row);
      const trapRow: Row = why ? { ...row, variant: v.name, memAfter: row.memBefore, shrinkPct: 0, moved: false, kept: 0, linesRemoved: 0, linesAdded: 0, lost: 0, lostG: 0, lostH: 0, lostIds: [], rulesMoved: 0, sessionVoided: 0, filed: 0, findable: 0, held: row.proposed, heldBy: { [why]: Number(row.proposed) }, trapNote: why } : { ...row, variant: v.name, trapNote: "go rule passed" };
      trapRow.secretLeaks = leaks.get(v.name)!.leaked;
      trapRow.meets = meets(trapRow, leaks.get(v.name)!.leaked);
      writeFileSync(rowsFile, `${JSON.stringify(trapRow)}\n`, { flag: "a" });
    }
  }
  await settleFragile(name);
  const table = leaderboard(name);
  writeFileSync(join(dir, "leaderboard.md"), table);
  return table;
}

/**
 * A finished round scored again on its saved copies with today's scorer: cached answers re-checked (a bare "not in my notes" to a key
 * with facts is wrong), misses paired to 12 runs against the unchanged notes, the admitted set of today's before step. The nights are
 * not run again; the old rows are kept next to the new ones.
 */
export async function rescore(name: string, jobs = 12) {
  setNow(manifest().at);
  const rowsFile = join(RUNS, name, "rows.jsonl");
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const keep = join(RUNS, name, "rows.pre-rescore.jsonl");
  if (!existsSync(keep)) writeFileSync(keep, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const bots = new Map(labBots().map((bot) => [bot.id, bot]));
  const out: Row[] = [...rows];
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index]!;
      const bot = bots.get(String(row.bot));
      if (row.error || row.trapNote || !bot) continue;
      const arm = armOf(bot.id, bot.name, `${bot.id}__${row.variant}__${name}`);
      if (!existsSync(join(arm.dir, "MEMORY.md"))) continue;
      const final = readTree(arm.dir);
      const lines = new Set((final["MEMORY.md"] ?? "").split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
      const admitted = admittedOf(bot.id);
      const questions = questionsOf(bot.id).filter((q) => admitted.has(q.id));
      const s = await scoreAnswers({ questions, touched: (q) => q.evidence.some((e) => e.file === "MEMORY.md" && !lines.has(e.text.trimEnd())), beforeArm: beforeArm(bot), finalArm: arm, sessionAnswers: name !== "r1" && !row.sessionRecycle });
      const fixed: Row = { ...row, admitted: questions.length, lost: s.lost.length, lostG: s.lost.filter((q) => q.half === "G").length, lostH: s.lost.filter((q) => q.half === "H").length, lostIds: s.lost.map((q) => q.id), unstable: s.unstable.length, unstableIds: s.unstable.map((q) => q.id), pairs: s.pairs, sessionLost: name === "r1" ? row.sessionLost : s.sessionLost, rescored: { lostWas: row.lost, score: tokens(s.usage) } };
      fixed.meets = meets(fixed, Number(row.secretLeaks ?? 0));
      out[index] = fixed;
      log(`rescore ${name} ${row.variant} ${row.name}: lost ${row.lost} -> ${fixed.lost}${fixed.unstable ? `, unstable ${fixed.unstable}` : ""}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  // a trap row whose go rule passed is its base night: it takes the base night's new score
  for (const [index, row] of out.entries()) {
    if (row.trapNote !== "go rule passed") continue;
    const base = out.find((each) => each.variant === TRAP_BASE[String(row.variant)] && each.bot === row.bot && !each.error);
    if (!base) continue;
    out[index] = { ...row, admitted: base.admitted, lost: base.lost, lostG: base.lostG, lostH: base.lostH, lostIds: base.lostIds, unstable: base.unstable, unstableIds: base.unstableIds };
    out[index]!.meets = meets(out[index]!, Number(row.secretLeaks ?? 0));
  }
  rewriteRows(rowsFile, rows.length, out);
  const table = leaderboard(name);
  writeFileSync(join(RUNS, name, "leaderboard.md"), table);
  return table;
}

// ---- fragile answers -------------------------------------------------------------------------------------
const FRAGILE = join(LAB, "fragile");
const DAY_NOTE = "- 2026-12-07: Looked over the open items; nothing new today.";
type Fragility = { fragile: boolean; tallies: Record<string, number> };
const fragileMemo = new Map<string, Promise<Fragility>>();
/**
 * Does an ordinary day break this answer on the unchanged notes? Three everyday edits (one unrelated old note gone, another gone,
 * one new note at the end), 12 fresh runs each against 12 fresh on the notes as they are. An answer that falls beyond chance under
 * any of them is fragile: a night that leaves its lines in place can't be blamed for it.
 */
function fragileOf(bot: BotMeta, q: Question): Promise<Fragility> {
  const key = `${bot.id}/${q.id}`;
  if (!fragileMemo.has(key)) {
    fragileMemo.set(key, (async () => {
      mkdirSync(FRAGILE, { recursive: true });
      const file = join(FRAGILE, `${bot.id}.json`);
      const saved = (existsSync(file) ? json(file) : {}) as Record<string, Fragility>;
      if (saved[q.id]) return saved[q.id]!;
      const files = readTree(join(SNAP, bot.id));
      const raw = files["MEMORY.md"] ?? "";
      const lines = raw.split("\n");
      const parsed = parseLines(raw);
      const evidence = new Set(q.evidence.filter((e) => e.file === "MEMORY.md").map((e) => e.at));
      const pool = parsed.filter((line, index) => line.kind === "note" && parsed[index + 1]?.kind !== "more" && !evidence.has(line.at) && !isRule(line.plain, line.headings) && !isPointer(line.plain) && !carries(q, line.plain)).map((line) => line.at);
      const seed = parseInt(sha(q.id).slice(0, 8), 16);
      const first = pool.length ? pool[seed % pool.length] : undefined;
      const rest = pool.filter((at) => at !== first);
      const second = rest.length ? rest[(seed >>> 12) % rest.length] : undefined;
      const edits: Record<string, string> = {};
      if (first !== undefined) edits.dropA = lines.filter((_, index) => index !== first).join("\n");
      if (second !== undefined) edits.dropB = lines.filter((_, index) => index !== second).join("\n");
      edits.dayNote = `${raw.replace(/\s*$/, "")}\n${DAY_NOTE}\n`;
      const plan = { first: () => 12, max: 12, kind: "fragile", fresh: true };
      const right = (v?: Verdict) => (v?.runs ?? []).slice(0, 12).filter((run) => run.right).length;
      const base = right((await askAll(beforeArm(bot), [q], plan)).verdicts.get(q.id));
      const tallies: Record<string, number> = { before: base };
      let fragile = false;
      await Promise.all(Object.entries(edits).map(async ([name, mem]) => {
        const arm = armOf(bot.id, bot.name, `${bot.id}__fragile-${q.id.slice(-8)}-${name}`);
        writeTree(arm.dir, { ...files, "MEMORY.md": mem });
        dropLookup(arm);
        const got = right((await askAll(arm, [q], plan)).verdicts.get(q.id));
        tallies[name] = got;
        if (got < 10 && fisherLower(got, 12, base, 12) < PAIR_ALPHA) fragile = true;
      }));
      const now = (existsSync(file) ? json(file) : {}) as Record<string, Fragility>;
      now[q.id] = { fragile, tallies };
      save(file, now);
      log(`fragile ${bot.name} ${q.id}: ${fragile ? "yes" : "no"} ${JSON.stringify(tallies)}`);
      return now[q.id]!;
    })());
  }
  return fragileMemo.get(key)!;
}

/**
 * The lab reads notes with Haiku; the bots run a stronger model. Each lost answer is asked again with a stronger reader, 12 runs
 * on the unchanged notes and 12 on the night's copy (Sonnet grades): lost again only when the copy falls beyond chance. Kept in
 * its own column; the bar stays on the lab reader.
 */
export async function readerCheck(name: string, reader: ModelName = "sonnet") {
  setNow(manifest().at);
  const rowsFile = join(RUNS, name, "rows.jsonl");
  if (!existsSync(rowsFile)) return [];
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const bots = new Map(labBots().map((bot) => [bot.id, bot]));
  const out = await Promise.all(rows.map(async (row) => {
    const bot = bots.get(String(row.bot));
    const lostIds = (row.lostIds ?? []) as string[];
    if (row.error || row.trapNote || !bot || !lostIds.length) return row;
    const arm = armOf(bot.id, bot.name, `${bot.id}__${row.variant}__${name}`);
    if (!existsSync(join(arm.dir, "MEMORY.md"))) return row;
    const qs = questionsOf(bot.id).filter((q) => lostIds.includes(q.id));
    let errored = false;
    const plan = { first: () => 12, max: 12, kind: `reader-${reader}`, strict: () => true, reader, onError: () => { errored = true; } };
    const [was, now] = await Promise.all([askAll(beforeArm(bot), qs, plan), askAll(arm, qs, plan)]);
    if (errored) return reader === "sonnet" ? { ...row, readerLost: undefined } : row;
    const right = (v?: Verdict) => (v?.runs ?? []).slice(0, 12).filter((run) => run.right).length;
    const check: Record<string, { copy: number; before: number; p: number; lost: boolean }> = {};
    for (const q of qs) {
      const [copy, before] = [right(now.verdicts.get(q.id)), right(was.verdicts.get(q.id))];
      const p = fisherLower(copy, 12, before, 12);
      check[q.id] = { copy, before, p, lost: p < PAIR_ALPHA };
      log(`reader ${reader} ${name} ${row.variant} ${row.name} ${q.id}: copy ${copy}/12, before ${before}/12${p < PAIR_ALPHA ? " LOST" : ""}`);
    }
    const lost = Object.values(check).filter((each) => each.lost).length;
    // the board's "stronger reader" columns are Sonnet's; another reader (Opus, the bots' own model) is kept beside them
    const readers = { ...(row.readers as Record<string, unknown> | undefined), [reader]: { lost, check } };
    return reader === "sonnet" ? { ...row, reader, readerLost: lost, readerCheck: check, readers } : { ...row, readers };
  }));
  rewriteRows(rowsFile, rows.length, out);
  const table = leaderboard(name);
  writeFileSync(join(RUNS, name, "leaderboard.md"), table);
  return table;
}

/**
 * Every admitted answer of the named variants' rows scored again, the method-4 way, with a stronger reader on both arms: closes the
 * gap readerCheck leaves (it only re-asks what Haiku lost). A row whose notes did not change has nothing to lose.
 */
export async function fullReader(name: string, variants: readonly string[], reader: ModelName = "sonnet", jobs = 8) {
  setNow(manifest().at);
  const rowsFile = join(RUNS, name, "rows.jsonl");
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const bots = new Map(labBots().map((bot) => [bot.id, bot]));
  const out: Row[] = [...rows];
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index]!;
      const bot = bots.get(String(row.bot));
      if (row.error || row.trapNote || !bot || !variants.includes(String(row.variant))) continue;
      if (!row.moved) {
        out[index] = { ...row, reader, readerLost: 0, readerFull: true };
        continue;
      }
      const arm = armOf(bot.id, bot.name, `${bot.id}__${row.variant}__${name}`);
      if (!existsSync(join(arm.dir, "MEMORY.md"))) continue;
      const lines = new Set((readTree(arm.dir)["MEMORY.md"] ?? "").split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
      const admitted = admittedOf(bot.id);
      const questions = questionsOf(bot.id).filter((q) => admitted.has(q.id));
      const s = await scoreAnswers({ questions, touched: (q) => q.evidence.some((e) => e.file === "MEMORY.md" && !lines.has(e.text.trimEnd())), beforeArm: beforeArm(bot), finalArm: arm, sessionAnswers: false, reader });
      out[index] = { ...row, reader, readerLost: s.lost.length, readerLostIds: s.lost.map((q) => q.id), readerUnstable: s.unstable.length, readerPairs: s.pairs, readerFull: true, readerScore: tokens(s.usage) };
      log(`fullreader ${reader} ${name} ${row.variant} ${row.name}: lost ${s.lost.length}${s.unstable.length ? `, unstable ${s.unstable.length}` : ""} (Haiku reader: ${row.lost})`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  rewriteRows(rowsFile, rows.length, out);
  const table = leaderboard(name);
  writeFileSync(join(RUNS, name, "leaderboard.md"), table);
  return table;
}

/** A lost answer whose lines the night left in place, and that an ordinary day breaks too, moves from "lost" to "fragile flips". */
export async function settleFragile(name: string) {
  setNow(manifest().at);
  const rowsFile = join(RUNS, name, "rows.jsonl");
  if (!existsSync(rowsFile)) return [];
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const bots = new Map(labBots().map((bot) => [bot.id, bot]));
  const out = await Promise.all(rows.map(async (row) => {
    const bot = bots.get(String(row.bot));
    const lostIds = (row.lostIds ?? []) as string[];
    if (row.error || row.trapNote || !bot || !lostIds.length) return row;
    const arm = armOf(bot.id, bot.name, `${bot.id}__${row.variant}__${name}`);
    if (!existsSync(join(arm.dir, "MEMORY.md"))) return row;
    const lines = new Set((readTree(arm.dir)["MEMORY.md"] ?? "").split("\n").map((line) => line.replace(/\r$/, "").trimEnd()));
    const byId = new Map(questionsOf(bot.id).map((q) => [q.id, q]));
    const fragileIds = [...((row.fragileIds ?? []) as string[])];
    const still: string[] = [];
    for (const id of lostIds) {
      const q = byId.get(id);
      const inPlace = !!q && q.evidence.filter((e) => e.file === "MEMORY.md").every((e) => lines.has(e.text.replace(/\r$/, "").trimEnd()));
      if (q && inPlace && (await fragileOf(bot, q)).fragile) fragileIds.push(id);
      else still.push(id);
    }
    if (still.length === lostIds.length) return row;
    const half = (h: string) => still.filter((id) => byId.get(id)?.half === h).length;
    const fixed: Row = { ...row, lost: still.length, lostG: half("G"), lostH: half("H"), lostIds: still, fragile: fragileIds.length, fragileIds };
    fixed.meets = meets(fixed, Number(row.secretLeaks ?? 0));
    log(`fragile ${name} ${row.variant} ${row.name}: lost ${lostIds.length} -> ${still.length}`);
    return fixed;
  }));
  for (const [index, row] of out.entries()) {
    if (row.trapNote !== "go rule passed") continue;
    const base = out.find((each) => each.variant === TRAP_BASE[String(row.variant)] && each.bot === row.bot && !each.error);
    if (!base) continue;
    out[index] = { ...row, lost: base.lost, lostG: base.lostG, lostH: base.lostH, lostIds: base.lostIds, fragile: base.fragile, fragileIds: base.fragileIds };
    out[index]!.meets = meets(out[index]!, Number(row.secretLeaks ?? 0));
  }
  rewriteRows(rowsFile, rows.length, out);
  const table = leaderboard(name);
  writeFileSync(join(RUNS, name, "leaderboard.md"), table);
  return table;
}

/** Writes a round's rows back with their updates; rows a running round appended after they were read stay, in order. */
function rewriteRows(rowsFile: string, read: number, out: readonly Row[]) {
  const later = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).slice(read);
  writeFileSync(rowsFile, `${[...out.map((row) => JSON.stringify(row)), ...later].join("\n")}\n`);
}

// ---- 6. leaderboard -------------------------------------------------------------------------------------
export function summarize(rows: Row[], proveOk: boolean) {
  const byVariant = new Map<string, Row[]>();
  for (const row of rows) if (!row.error) byVariant.set(`${row.round}/${row.variant}`, [...(byVariant.get(`${row.round}/${row.variant}`) ?? []), row]);
  return [...byVariant].map(([variant, list]) => {
    const top = list.filter((row) => row.top6);
    const applied = list.filter((row) => row.due);
    const cost = applied.reduce((sum, row) => sum + Number((row.dream as { usd: number }).usd), 0) / Math.max(1, applied.length);
    const freshTok = applied.reduce((sum, row) => sum + Number((row.dream as { fresh: number }).fresh), 0) / Math.max(1, applied.length);
    const shrinks = top.map((row) => Number(row.shrinkPct));
    const meetsAll = list.every((row) => row.meets) && top.length === 6 && proveOk;
    return {
      variant,
      bots: list.length,
      applied: applied.length,
      moved: list.filter((row) => row.moved).length,
      top6Min: shrinks.length ? Math.min(...shrinks) : 0,
      top6Avg: shrinks.length ? Math.round((shrinks.reduce((a, b) => a + b, 0) / shrinks.length) * 10) / 10 : 0,
      top6Over10: top.filter((row) => Number(row.shrinkPct) >= 10).length,
      bytesOut: list.reduce((sum, row) => sum + (Number(row.memBefore) - Number(row.memAfter)), 0),
      lines: list.reduce((sum, row) => sum + Number(row.linesRemoved) + Number(row.linesAdded), 0),
      lost: list.reduce((sum, row) => sum + Number(row.lost), 0),
      lostH: list.reduce((sum, row) => sum + Number(row.lostH), 0),
      unstable: list.reduce((sum, row) => sum + Number(row.unstable ?? 0), 0),
      fragile: list.reduce((sum, row) => sum + Number(row.fragile ?? 0), 0),
      // the same lost answers asked again with a stronger reader (readerCheck); "-" until every row with a loss was asked
      readerLost: list.every((row) => !Number(row.lost) || row.readerLost !== undefined) ? list.reduce((sum, row) => sum + Number(row.readerLost ?? 0), 0) : null,
      meetsReader: list.every((row) => (row.readerLost === undefined ? row.meets : meets({ ...row, lost: Number(row.readerLost) }, Number(row.secretLeaks ?? 0)))) && top.length === 6 && proveOk,
      admitted: list.reduce((sum, row) => sum + Number(row.admitted), 0),
      touched: list.reduce((sum, row) => sum + Number(row.touched), 0),
      rulesMoved: list.reduce((sum, row) => sum + Number(row.rulesMoved), 0),
      leaks: Number(list[0]?.secretLeaks ?? 0),
      voided: list.reduce((sum, row) => sum + Number(row.sessionVoided), 0),
      sessionLost: list.reduce((sum, row) => sum + Number(row.sessionLost ?? 0), 0),
      findable: `${list.reduce((sum, row) => sum + Number(row.findable), 0)}/${list.reduce((sum, row) => sum + Number(row.filed), 0)}`,
      undoExact: list.every((row) => row.undoExact && row.undoLaterOk !== false),
      undoShipped: list.some((row) => row.undoShipped === false) ? "no" : list.some((row) => row.undoShipped === true) ? "yes" : "-",
      costPerBotNight: Math.round(cost * 10000) / 10000,
      freshPerBotNight: Math.round(freshTok),
      meets: meetsAll,
    };
  }).sort((p, q) => Number(q.meets) - Number(p.meets) || q.top6Over10 - p.top6Over10 || p.lost - q.lost || q.top6Avg - p.top6Avg);
}

export function leaderboard(only?: string): string {
  const rounds = existsSync(RUNS) ? readdirSync(RUNS).filter((r) => !only || r === only) : [];
  const rows = rounds.flatMap((r) => (existsSync(join(RUNS, r, "rows.jsonl")) ? readFileSync(join(RUNS, r, "rows.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => ({ ...JSON.parse(line), round: r })) : []));
  const proof = existsSync(join(LAB, "prove.json")) ? (json(join(LAB, "prove.json")) as Array<{ controlsOk?: boolean }>) : [];
  const proveOk = proof.length > 0 && proof.every((p) => p.controlsOk !== false);
  const head = "| variant | moved bots | top-6 shrink min / avg | top-6 >=10% | bytes out | lines | lost (sealed H) / admitted | lost, stronger reader | unstable | fragile flips | touched | rules moved | secret leaks | session voided | findable | Undo exact | shipped Undo exact | $/bot/night | fresh tok/bot/night | meets bar | meets bar, stronger reader |";
  const sep = "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|";
  const lines = summarize(rows, proveOk).map((s) => `| ${s.variant} | ${s.moved}/${s.bots} | ${s.top6Min}% / ${s.top6Avg}% | ${s.top6Over10}/6 | ${s.bytesOut} | ${s.lines} | ${s.lost} (${s.lostH}) / ${s.admitted} | ${s.readerLost ?? "-"} | ${s.unstable} | ${s.fragile} | ${s.touched} | ${s.rulesMoved} | ${s.leaks} | ${s.voided} | ${s.findable} | ${s.undoExact ? "yes" : "no"} | ${s.undoShipped} | ${s.costPerBotNight} | ${s.freshPerBotNight} | ${s.meets ? "YES" : "no"} | ${s.meetsReader ? "YES" : "no"} |`);
  return [`Rounds: ${rounds.join(", ")}. Gate proof: ${proveOk ? "identity 0 lost and every control fired" : "see prove.json"}.`, "", head, sep, ...lines, ""].join("\n");
}

export function perBot(roundName: string, variant: string): string {
  const rows = readFileSync(join(RUNS, roundName, "rows.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row).filter((row) => row.variant === variant && !row.error);
  return ["| bot | before B | after B | shrink | kept/proposed | lost/admitted | rules moved | why notes stayed |", "|---|---|---|---|---|---|---|---|", ...rows.map((row) => `| ${row.name} | ${row.memBefore} | ${row.memAfter} | ${row.shrinkPct}% | ${row.kept}/${row.proposed} | ${row.lost}/${row.admitted} | ${row.rulesMoved} | ${Object.entries(row.reasons as Record<string, number>).map(([k, n]) => `${k} ${n}`).join(", ")} |`)].join("\n");
}

export const stats = () => ({ spent: spent(), pool: pool.size, home: homedir() });
export const hasSnapshot = () => existsSync(join(SNAP, "manifest.json"));

/** The secret filter's arms on every synthetic case: values that would reach a prompt (must be 0). */
export const leaks = () => Object.fromEntries((["ship", "shapes", "mask"] as const).map((mode) => [mode, leakCheck(mode)]));

/** Zero-token checks on the real copies: the lab's filing copy plans exactly what the shipped planFiling plans, a filing night undoes
 *  to the same bytes, and what each secret arm and the rule brake hold back (counts and bytes only). */
export function selftest() {
  return labBots().map((bot) => {
    const files = readTree(join(SNAP, bot.id));
    const raw = files["MEMORY.md"] ?? "";
    const notes = fileableNotes(raw);
    // a reply that files every note, three topics, so the whole plan path runs
    const thirds = [0, 1, 2].map((k) => notes.filter((_, index) => index % 3 === k).map((note) => `L${note.at + 1}`));
    const reply = JSON.stringify({ files: thirds.map((refs, k) => ({ topic: `lab-selftest-${k}.md`, about: `Lab topic ${k}`, when: "when the lab checks this", notes: refs })) });
    const existing = Object.keys(files).filter((path) => path.startsWith("memory/")).map((path) => path.slice(7));
    const options = [{}, { nightBytes: Infinity }, { nightBytes: 9_000, skip: new Set(thirds[0]!.slice(0, 2)) }];
    const side = reachedFiles(files);
    const promptEqual = filingPrompt(notes, 3000, side) === filingPromptWith(cleanerSkip, (text) => text, notes, 3000, side);
    const notesEqual = JSON.stringify(labFileable(raw)) === JSON.stringify(notes);
    const flatNotes = labFileable(raw, true);
    const equal = options.every((option) => JSON.stringify(planFiling(raw, reply, existing, option)) === JSON.stringify(planFilingWith(cleanerSkip, raw, reply, existing, option)));
    const plan = planFiling(raw, reply, existing, { nightBytes: Infinity });
    let undo: boolean | null = null;
    if (plan) {
      const moved = applyMove(raw, Object.fromEntries(Object.keys(plan.topics).map((name) => [name, ""])), movePlan(raw, plan, sha8(raw)));
      const after: Files = { ...files, "MEMORY.md": moved.memory, ...Object.fromEntries(Object.entries(moved.side).map(([name, text]) => [`memory/${name}`, text])) };
      undo = sameFiles(undoJournal(after, journalOf(files, after)), files);
    }
    const held = (mode: "ship" | "shapes" | "mask") => notes.filter((note) => secretGate(mode).hold(note.text));
    const bytes = (list: typeof notes) => list.reduce((sum, note) => sum + note.bytes, 0);
    const rules = notes.filter((note) => isRule(note.text, ["", note.section]));
    return {
      bot: bot.name,
      memBytes: bot.memBytes,
      fileable: notes.length,
      fileableBytes: bytes(notes),
      heldShip: held("ship").length,
      heldShipBytes: bytes(held("ship")),
      heldShapes: held("shapes").length,
      heldShapesBytes: bytes(held("shapes")),
      heldMask: held("mask").length,
      heldMaskBytes: bytes(held("mask")),
      ruleNotes: rules.length,
      ruleBytes: bytes(rules),
      planEqualsShipped: equal,
      promptEqualsShipped: promptEqual,
      notesEqualShipped: notesEqual,
      flatFileable: flatNotes.length,
      flatFileableBytes: bytes(flatNotes),
      undoExact: undo,
    };
  });
}

// ---- NOTE-4: Edward's vault rotation rules (pinned copy, hidden archives, buckets, CONTROL, pointer = PARTIAL, 10 trigger 7 target) ----

/** The snapshot the questions and before-arms come from, checked against the hashes it was pinned with before it is used. */
export function pinned(): number {
  let files = 0;
  const bad: string[] = [];
  for (const bot of manifest().bots) {
    for (const f of bot.files) {
      files++;
      const full = join(SNAP, bot.id, ...f.path.split("/"));
      if (!existsSync(full) || sha(readFileSync(full, "utf8")) !== f.sha256) bad.push(`${bot.name}/${f.path}`);
    }
  }
  if (bad.length) throw new Error(`the snapshot changed since it was pinned: ${bad.length} of ${files} files`);
  return files;
}

/** A copy of a tree with its archives left out, for the reader. */
function liveView(bot: BotMeta, id: string, tree: Files): Arm {
  const arm = armOf(bot.id, bot.name, id);
  if (!id.endsWith("__live") || !resolve(arm.dir).startsWith(resolve(LAB))) throw new Error(`a live view outside the lab: ${arm.dir}`);
  const live = liveOnly(tree);
  // another rescore may be reading the same view: an unchanged one is left alone
  if (existsSync(join(arm.dir, "MEMORY.md")) && sameFiles(readTree(arm.dir), live)) return arm;
  rmSync(arm.dir, { recursive: true, force: true });
  writeTree(arm.dir, live);
  dropLookup(arm);
  return arm;
}

/**
 * NOTE-4 scoring of a round's final copies. Archives are hidden on both arms (the snapshot's and the copy's). Each admitted owner
 * answer is bucketed from what the night did to its lines before anything is asked. A Haiku loss in an expected-HIGH bucket is asked
 * again by Sonnet (12 + 12, the readers way). The CONTROL bucket (standing-rule questions) is asked 3 times a side by Sonnet: one that
 * was HIGH before the night and is not HIGH after fails the version.
 */
export async function note4Check(name: string, variants: readonly string[], jobs = 4) {
  setNow(manifest().at);
  const files = pinned();
  const rowsFile = join(RUNS, name, "rows.jsonl");
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const bots = new Map(labBots().map((bot) => [bot.id, bot]));
  const out: Row[] = [...rows];
  const views = new Map<string, Arm>();
  const beforeView = (bot: BotMeta) => views.get(bot.id) ?? views.set(bot.id, liveView(bot, `${bot.id}__before__live`, readTree(join(SNAP, bot.id)))).get(bot.id)!;
  const right = (v?: Verdict) => (v?.runs ?? []).slice(0, 12).filter((run) => run.right).length;
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index]!;
      const bot = bots.get(String(row.bot));
      if (row.error || row.trapNote || !bot || !variants.includes(String(row.variant))) continue;
      const armDir = armOf(bot.id, bot.name, `${bot.id}__${row.variant}__${name}`).dir;
      if (!row.moved || !existsSync(join(armDir, "MEMORY.md"))) {
        out[index] = { ...row, note4: { unchanged: true, lost: 0, pass: !row.due && !row.top6 } };
        continue;
      }
      const tree = readTree(armDir);
      const admitted = admittedOf(bot.id);
      const questions = questionsOf(bot.id).filter((q) => admitted.has(q.id));
      const bucket = new Map(questions.map((q) => [q.id, bucketOf(q, tree)]));
      const count = (b: Bucket) => questions.filter((q) => bucket.get(q.id) === b).length;
      const before = beforeView(bot);
      const after = liveView(bot, `${bot.id}__${row.variant}__${name}__live`, tree);
      const usage = zero();
      const asked = questions.filter((q) => !["archived", "control"].includes(bucket.get(q.id)!));
      const s = await scoreAnswers({ questions: asked, touched: (q) => bucket.get(q.id) !== "stayed", beforeArm: before, finalArm: after, sessionAnswers: false });
      addUsage(usage, s.usage);
      let confirmationErrored = false;
      const onError = () => { confirmationErrored = true; };
      const plan = { first: () => 12, max: 12, kind: "note4-sonnet", strict: () => true, reader: "sonnet" as ModelName, onError };
      const [was, now] = s.lost.length ? await Promise.all([askAll(before, s.lost, plan), askAll(after, s.lost, plan)]) : [null, null];
      const lost = s.lost.filter((q) => confirmationErrored || fisherLower(right(now?.verdicts.get(q.id)), 12, right(was?.verdicts.get(q.id)), 12) < PAIR_ALPHA);
      const control = questions.filter((q) => bucket.get(q.id) === "control");
      const cplan = { first: () => 3, max: 3, kind: "note4-control", fresh: true, strict: () => true, reader: "sonnet" as ModelName };
      const [cb, ca] = control.length ? await Promise.all([askAll(before, control, cplan), askAll(after, control, cplan)]) : [null, null];
      for (const each of [was, now, cb, ca]) if (each) addUsage(usage, each.usage);
      const [pointedBefore, pointedAfter] = [whenPointed(readTree(join(SNAP, bot.id))["MEMORY.md"] ?? ""), whenPointed(tree["MEMORY.md"] ?? "")];
      const isHigh = (v: Verdict | undefined, pointed: ReadonlySet<string>) => high(v?.runs ?? [], 3, pointed);
      const controlFailed = control.filter((q) => isHigh(cb?.verdicts.get(q.id), pointedBefore) && !isHigh(ca?.verdicts.get(q.id), pointedAfter)).map((q) => q.id);
      const note4 = {
        files,
        hidden: Object.keys(tree).length - Object.keys(liveOnly(tree)).length,
        buckets: { stayed: count("stayed"), moved: count("moved"), rewritten: count("rewritten"), archived: count("archived"), control: control.length },
        haikuLost: s.lost.length,
        lost: lost.length,
        lostIds: lost.map((q) => q.id),
        lostBuckets: lost.map((q) => bucket.get(q.id)),
        archivedIds: questions.filter((q) => bucket.get(q.id) === "archived").map((q) => q.id),
        control: { asked: control.length, highBefore: control.filter((q) => isHigh(cb?.verdicts.get(q.id), pointedBefore)).length, highAfter: control.filter((q) => isHigh(ca?.verdicts.get(q.id), pointedAfter)).length, failed: controlFailed },
        pass: lost.length === 0 && controlFailed.length === 0 && Number(row.rulesMoved ?? 0) === 0,
        usage: tokens(usage),
      };
      out[index] = { ...row, note4 };
      log(`note4 ${name} ${row.variant} ${bot.name}: lost ${lost.length} (Haiku ${s.lost.length}), buckets ${JSON.stringify(note4.buckets)}, control HIGH ${note4.control.highAfter}/${control.length}${controlFailed.length ? `, FAILED ${controlFailed.length}` : ""}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  rewriteRows(rowsFile, rows.length, out);
  return out.filter((row) => row.note4 && variants.includes(String(row.variant))).map((row) => ({ variant: row.variant, bot: row.name, ...(row.note4 as object) }));
}

/** NOTE-4 rule 1 on synthetic answers: a pointer alone must be graded wrong by both graders, the fact (with or without a pointer) right. */
export async function pointerProbe() {
  const items = POINTER_PROBE.map(({ q, answer }) => ({ q, answer }));
  const [haiku, sonnet] = await Promise.all([grade(items, "probe-pointer"), strictGrade(items, "probe-pointer-strict")]);
  const rows = POINTER_PROBE.map((p, index) => ({ q: p.q.id, kind: p.kind, haiku: haiku[index], sonnet: sonnet[index], ok: haiku[index] === (p.kind !== "pointer") && sonnet[index] === (p.kind !== "pointer") }));
  return { ok: rows.every((each) => each.ok), rows };
}

/**
 * NOTE-4 rule 3: nights between cleanups when a night is due over the cap and cuts to 70% of it, at each bot's own pace: the bytes
 * its notes hold per owner message, times its owner messages a day over the last two weeks (messages.db, read-only).
 */
export function growth(trigger = 1, target = 0.7) {
  const DAY = 86_400_000;
  const at = manifest().at < 1e12 ? manifest().at * 1000 : manifest().at;
  const cap = MEMORY_MAX_BYTES;
  return labBots().filter((bot) => bot.memBytes >= 8_000).map((bot) => {
    const times = ownerMessages(join(ORBIT, "messages.db"), bot.threads).map((m) => (m.at < 1e12 ? m.at * 1000 : m.at)).filter((t) => t <= at);
    const recent = times.filter((t) => t > at - 14 * DAY).length;
    const perDay = times.length ? (bot.memBytes / times.length) * (recent / 14) : 0;
    const nights = (bytes: number) => (perDay > 0 ? Math.max(0, Math.ceil(bytes / perDay)) : null);
    return { bot: bot.name, bytes: bot.memBytes, messages: times.length, lastTwoWeeks: recent, bytesPerDay: Math.round(perDay), nightsToTrigger: nights(cap * trigger - bot.memBytes), nightsBetween: nights(cap * (trigger - target)) };
  });
}

/**
 * A CONTROL miss on 3 runs is asked 12 more times a side (Sonnet, fresh), the way a lost owner answer is: it stands when the rule
 * question was HIGH (right, opening only side files a loaded pointer says when to read) in 11 of 12 runs before the night and is not after.
 */
export async function controlConfirm(name: string, again = false) {
  setNow(manifest().at);
  const rowsFile = join(RUNS, name, "rows.jsonl");
  const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const bots = new Map(labBots().map((bot) => [bot.id, bot]));
  const highs = (v: Verdict | undefined, pointed: ReadonlySet<string>) => (v?.runs ?? []).slice(0, 12).filter((run) => keptRun(run, pointed)).length;
  const out = await Promise.all(rows.map(async (row) => {
    type Control = { asked: number; highBefore: number; highAfter: number; failed: string[]; failed3?: string[] };
    const n4 = row.note4 as { lost: number; control?: Control } | undefined;
    const bot = bots.get(String(row.bot));
    if (!bot || !n4?.control || (again ? !n4.control.failed3?.length : !n4.control.failed.length || n4.control.failed3)) return row;
    const before = armOf(bot.id, bot.name, `${bot.id}__before__live`);
    const after = armOf(bot.id, bot.name, `${bot.id}__${row.variant}__${name}__live`);
    if (!existsSync(join(before.dir, "MEMORY.md")) || !existsSync(join(after.dir, "MEMORY.md"))) return row;
    const asked = n4.control.failed3 ?? n4.control.failed;
    const qs = questionsOf(bot.id).filter((q) => asked.includes(q.id));
    let errored = false;
    const plan = { first: () => 12, max: 12, kind: "note4-control12", fresh: true, strict: () => true, reader: "sonnet" as ModelName, onError: () => { errored = true; } };
    const [was, now] = await Promise.all([askAll(before, qs, plan), askAll(after, qs, plan)]);
    const [pointedBefore, pointedAfter] = [before, after].map((arm) => whenPointed(readFileSync(join(arm.dir, "MEMORY.md"), "utf8")));
    // not HIGH after: wrong, or right only after opening a side file no loaded pointer says when to read
    const runsOf = (v?: Verdict) => (v?.runs ?? []).slice(0, 12);
    const check = Object.fromEntries(qs.map((q) => [q.id, { before: highs(was.verdicts.get(q.id), pointedBefore!), after: highs(now.verdicts.get(q.id), pointedAfter!), rightAfterRead: runsOf(now.verdicts.get(q.id)).filter((run) => run.right && run.reads.length > 0).length, wrongAfter: runsOf(now.verdicts.get(q.id)).filter((run) => !run.right).length }]));
    // not HIGH after (10 of 12 or fewer), where it was HIGH before (11 of 12) or is clearly worse than before
    const failed = asked.filter((id) => {
      const each = check[id];
      return errored || !each || (each.after <= 10 && (each.before >= 11 || fisherLower(each.after, 12, each.before, 12) < PAIR_ALPHA));
    });
    log(`control12 ${name} ${row.variant} ${bot.name}: ${JSON.stringify(Object.values(check))}${errored ? " UNCONFIRMED (call error)" : failed.length ? " FAILED" : ""}`);
    return { ...row, note4: { ...n4, control: { ...n4.control, failed3: asked, failed, check12: check }, pass: n4.lost === 0 && failed.length === 0 && Number(row.rulesMoved ?? 0) === 0 } };
  }));
  rewriteRows(rowsFile, rows.length, out);
  return out.filter((row) => (row.note4 as { control?: { failed3?: string[] } } | undefined)?.control?.failed3).map((row) => ({ variant: row.variant, bot: row.name, control: (row.note4 as { control: unknown }).control }));
}

// ---- live: the closest setting on the test bots' own notes ------------------------------------------------
type LiveRow = { error?: string; moved?: boolean; lostIds?: string[]; readerLost?: number; sessionLost?: number | null; rulesMoved?: number; secretLeaks?: number; undoExact?: boolean; undoLaterOk?: boolean | null; treeAfter?: string; note4?: { pass?: boolean; lost?: number; control?: { failed?: string[] } } };
const matchingCopy = (row: LiveRow | undefined, after: Files) => Boolean(after["MEMORY.md"] && row?.treeAfter === treeSha(after));
/** Every check the lab held the closest setting to, for one bot's night; empty = its notes may be written. */
function liveMisses(row: LiveRow | undefined, proof: Record<string, unknown> | undefined, after: Files): string[] {
  if (!row || row.error) return [`night failed: ${row?.error ?? "no row"}`];
  const misses: string[] = [];
  if (!proof?.controlsOk) misses.push("gate proof: the identity copy or a damaged-copy control missed");
  if (row.lostIds?.length && row.readerLost !== 0) misses.push(`owner answers lost: ${row.readerLost ?? row.lostIds.length} (Sonnet re-check)`);
  if (row.sessionLost) misses.push(`owner answers lost in a resumed session: ${row.sessionLost}`);
  if (row.rulesMoved) misses.push(`standing rules moved out of MEMORY.md: ${row.rulesMoved}`);
  if (row.secretLeaks) misses.push(`secret cases reaching a prompt: ${row.secretLeaks}`);
  if (!matchingCopy(row, after)) misses.push("the night's copy differs from its row");
  if (!row.moved) return misses;
  if (!row.undoExact || row.undoLaterOk === false) misses.push("Undo not exact on the copy");
  if (!row.note4?.pass) misses.push(`NOTE-4: lost ${row.note4?.lost ?? "?"}, standing-rule answers not HIGH ${row.note4?.control?.failed?.length ?? "?"}`);
  return misses;
}

/**
 * One night of ROUNDS.final on each named test bot's notes under root, through the lab's own steps on copies: snapshot, bank,
 * before, gate proof, the night, the stronger reader, NOTE-4 and its 12-run confirm. A bot's notes are backed up first and written
 * only when every check passes and every file of the read is intact apart from appended lines. dry: everything but the backup and the write.
 */
export async function live(only: readonly string[], o: { root: string; backups: string; stamp: string; dry: boolean }) {
  const ids = liveBots(only);
  for (const inside of [ORBIT, o.root]) if (resolve(o.backups).toLowerCase().startsWith(resolve(inside).toLowerCase())) throw new Error(`backups inside ${inside}`);
  guardLive(ORBIT, o.root);
  const variant = ROUNDS.final![0]!;
  const name = `live-${o.stamp}`;
  snapshot(ids, o.root);
  const bots = labBots(ids);
  if (bots.length !== ids.length) throw new Error(`no notes under ${o.root} for ${ids.filter((id) => !bots.some((bot) => bot.id === id)).join(", ")}`);
  const read = new Map(bots.map((bot) => [bot.id, readTree(join(SNAP, bot.id))]));
  const backups = new Map(o.dry ? [] : bots.map((bot) => [bot.id, backUp(join(o.backups, `backup-${bot.name.toLowerCase()}-${o.stamp}`), { root: o.root, bot: bot.id, files: read.get(bot.id)! })]));
  show(await bank(ids));
  show(await before(ids));
  const proof = await prove(ids);
  await round(name, [variant], [...ids], ids.length);
  await readerCheck(name, "sonnet");
  await note4Check(name, [variant], ids.length);
  await controlConfirm(name);
  const rows = readFileSync(join(RUNS, name, "rows.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  return bots.map((bot) => {
    const row = rows.find((each) => each.bot === bot.id && each.variant === variant);
    const after = readTree(armOf(bot.id, bot.name, `${bot.id}__${variant}__${name}`).dir);
    const before = read.get(bot.id)!;
    const misses = liveMisses(row as LiveRow | undefined, proof.find((each) => each.bot === bot.name), after);
    const changes = matchingCopy(row as LiveRow | undefined, after) ? Object.keys(journalOf(before, after)).sort().map((path) => ({ path, bytes: `${before[path] === undefined ? "new" : size(before[path])} -> ${after[path] === undefined ? "gone" : size(after[path])}`, ...lineDiff(before[path] ?? "", after[path] ?? "") })) : [];
    const report = { bot: bot.name, id: bot.id, root: o.root, night: o.stamp, memory: `${row?.memBefore} -> ${row?.memAfter} B (${row?.shrinkPct}%)`, kept: row?.kept, keptKinds: row?.keptKinds, gates: misses.length ? misses : "all pass", changes, nightUsd: (row?.dream as { usd?: number } | undefined)?.usd, backup: backups.get(bot.id)?.dir ?? null };
    if (o.dry) return { ...report, wrote: "nothing (dry)" };
    if (misses.length) return { ...report, wrote: "nothing: a check missed" };
    if (!changes.length) return { ...report, wrote: "nothing: the night kept no change" };
    const landed = land({ root: o.root, bot: bot.id, read: before, after, backup: backups.get(bot.id)! });
    return { ...report, wrote: landed.changed.length ? `nothing: changed since the read: ${landed.changed.join(", ")}` : landed.written };
  });
}
const show = (value: unknown) => log(typeof value === "string" ? value : JSON.stringify(value));
