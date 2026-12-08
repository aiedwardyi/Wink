// The variants, by round. Every axis the designs and reviews disagree on (DREAM-JOINT, DREAM-DESIGN-OPUS/SOL, DREAM-REVIEW-ASTRA/SOL/FABLE/OPUS):
// change unit, writer model, gate, gate strictness, size goal, secret filter, rule brake, router, recall-safe topic names; plus the two zero-move traps.
import type { Variant } from "./engines.ts";

const ship = { engine: "file", goal: { kind: "ship" }, router: true, topics: 3, secrets: "ship", gate: ["quiz"], strict: "edit" } as const;
const cut15 = { kind: "cut", pct: 0.15 } as const;
const safe = { secrets: "mask", ruleBrake: true, safeTopics: true } as const;
const ALL_KINDS = ["file_note", "file_clause", "slim_pointer", "merge", "trim", "fix"] as const;
const r2Goal = { kind: "cut", pct: 0.2 } as const;
const edits = { engine: "edit", goal: cut15, minBytes: 8_000, ...safe, gate: ["quiz", "owner"], strict: "edit" } as const;
const r2 = { ...edits, goal: r2Goal, kinds: ALL_KINDS, maxChanges: 30 } as const;
const r3 = { ...r2, maxChanges: 40, refill: 2, push: true, quizRuns: 3, quizAngles: 2 } as const;

const r13 = { engine: "rewrite", goal: { kind: "cut", pct: 0.3 }, minBytes: 8_000, secrets: "mask", safeTopics: true, specificTopics: true, gate: ["meaning", "owner", "quiz"], strict: "all", quizRuns: 1, quizAngles: 2, quizBlind: true, gateReader: "sonnet" } as const;

export const VARIANTS: Variant[] = [
  // filing as it ships, by writer model (NOTE-1, NOTE-2 #1)
  { name: "file-ship-haiku", why: "shipped filing on the model the live note helper runs (Haiku 5.5, effort low)", ...ship, writer: "haiku", effort: "low" },
  { name: "file-ship-sonnet", why: "shipped filing on the model dream-check proved (Sonnet 5.5)", ...ship, writer: "sonnet" },
  { name: "file-ship-opus", why: "shipped filing on Opus 5.5", ...ship, writer: "opus" },
  { name: "file-sonnet-norouter", why: "router off: is the routing check what eats the candidates (DREAM-REVIEW-FABLE 1a)", ...ship, writer: "sonnet", router: false },
  { name: "file-sonnet-mask", why: "secret filter masks instead of skipping, rule brake, recall-safe topics (DREAM-REVIEW-OPUS 2,3)", ...ship, writer: "sonnet", ...safe, gate: ["recall", "quiz"] },
  { name: "file-sonnet-situation", why: "situation test instead of the quiz (DREAM-REVIEW-FABLE idea 2)", ...ship, writer: "sonnet", ...safe, gate: ["situation"] },
  { name: "file-sonnet-cut15", why: "filing with a 15% goal for every bot from 8 KB (no 16 KB stop), notes under no heading may file too, recall + quiz + owner gates", engine: "file", writer: "sonnet", goal: cut15, minBytes: 8_000, router: true, topics: 3, flat: true, ...safe, gate: ["recall", "quiz", "owner"], strict: "edit" },
  // one change unit at a time (joint's kinds)
  { name: "edit-clause-sonnet", why: "file clause only", ...edits, writer: "sonnet", kinds: ["file_clause"] },
  { name: "edit-merge-sonnet", why: "merge only", ...edits, writer: "sonnet", kinds: ["merge"] },
  { name: "edit-trim-sonnet", why: "trim only", ...edits, writer: "sonnet", kinds: ["trim"] },
  { name: "edit-fix-sonnet", why: "fix only", ...edits, writer: "sonnet", kinds: ["fix"] },
  // all kinds, by writer, gate and strictness
  { name: "edit-all-sonnet", why: "all five kinds, quiz + owner gate, hold only failing edits", ...edits, writer: "sonnet" },
  { name: "edit-all-haiku", why: "all kinds on Haiku 5.5 low", ...edits, writer: "haiku", effort: "low" },
  { name: "edit-all-opus", why: "all kinds on Opus 5.5", ...edits, writer: "opus" },
  { name: "edit-all-sonnet-owner", why: "owner questions only as the gate", ...edits, writer: "sonnet", gate: ["owner"] },
  { name: "edit-all-sonnet-quiz", why: "quiz only as the gate", ...edits, writer: "sonnet", gate: ["quiz"] },
  { name: "edit-all-sonnet-holdall", why: "any failure holds the whole night", ...edits, writer: "sonnet", strict: "all" },
  { name: "edit-all-sonnet-nobrake", why: "no rule brake: does the rules-stay-loaded check catch it", ...edits, writer: "sonnet", ruleBrake: false },
  { name: "edit-joint80-sonnet", why: "the joint's size goal: under 80% of the budget (19,200 B)", ...edits, writer: "sonnet", goal: { kind: "share", of: 0.8 }, minBytes: undefined },
  // the two zero-move traps, decided on top of a real night (no extra model calls)
  { name: "trap-holdout", why: "joint slice 1 go rule: every qualification bot, holdouts included, must land a move first (DREAM-REVIEW-ASTRA)", ...ship, writer: "haiku", effort: "low", trap: "holdout" },
  { name: "trap-coldstart", why: "owner-bank gate from cold under the proof budget: 64k fresh / 256k processed, 4 sessions, 4 min (DREAM-REVIEW-SOL)", ...edits, writer: "sonnet", gate: ["owner"], trap: "coldstart" },
  // ---- round 2: narrowed to the edit engine (r1: whole-note filing moved the most, shipped filing barely moves). New: one bad note no
  // longer sinks its whole change, slim_pointer (a long pointer line moves its words into the file it names: Wink and Pokkey hold
  // 39% and 57% of their bytes in pointer lines and have ~15% left to move otherwise), a 20% goal, and refill passes.
  { name: "r2-sonnet-slim", why: "all kinds + slim_pointer on Sonnet, 20% goal, quiz+owner per edit", ...r2, writer: "sonnet" },
  { name: "r2-opus-slim", why: "the same on Opus 5.5 (r1's biggest mover)", ...r2, writer: "opus" },
  { name: "r2-haiku-slim", why: "the same on Haiku 5.5 low (cheapest writer)", ...r2, writer: "haiku", effort: "low" },
  { name: "r2-sonnet-slim-refill", why: "Sonnet + one refill pass while over the goal", ...r2, writer: "sonnet", refill: 1 },
  { name: "r2-opus-slim-refill", why: "Opus + one refill pass while over the goal", ...r2, writer: "opus", refill: 1 },
  { name: "r2-sonnet-noslim", why: "Sonnet, 20% goal, all kinds but slim_pointer: what slim_pointer adds", ...r2, writer: "sonnet", kinds: ["file_note", "file_clause", "merge", "trim", "fix"] },
  { name: "r2-sonnet-movers", why: "only the two bulk movers: whole notes and slim pointers", ...r2, writer: "sonnet", kinds: ["file_note", "slim_pointer"] },
  { name: "r2-sonnet-slim-quiz", why: "quiz only as the gate (r1's quiz-only row lost the least)", ...r2, writer: "sonnet", gate: ["quiz"] },
  { name: "r2-sonnet-slim-cut25", why: "a 25% goal so gate holds still leave 10%", ...r2, writer: "sonnet", goal: { kind: "cut", pct: 0.25 } },
  { name: "r2-ship-sonnet", why: "shipped filing on Sonnet again, measured the round-2 way (the baseline)", ...ship, writer: "sonnet" },
  // ---- round 3: r2's best rows with three fixes (cut to five variants: the strict quiz makes a night 3-4x the calls). push: the writer keeps adding changes until they add up to the goal and sees each
  // line's bytes (r2 writers stopped at 4-12 changes on Wink); 2 refill passes; a strict quiz (two questions per change, three runs
  // each, every run right) for the findability losses r2 let through (a moved note the copy opened 7 times in 12).
  { name: "r3-sonnet", why: "Sonnet, all kinds, push, 2 refills, strict quiz + owner", ...r3, writer: "sonnet" },
  { name: "r3-opus", why: "the same on Opus 5.5", ...r3, writer: "opus" },
  { name: "r3-haiku", why: "the same on Haiku 5.5 low", ...r3, writer: "haiku", effort: "low" },
  { name: "r3-sonnet-movers", why: "whole notes + slim pointers only, push, 2 refills, strict quiz + owner", ...r3, writer: "sonnet", kinds: ["file_note", "slim_pointer"] },
  { name: "r3-sonnet-cut25", why: "r3-sonnet with a 25% goal", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 } },
  // ---- round 4: r3 with the night's gates reading like the bots' own model class. Every answer r1-r2 lost only to the Haiku
  // reader came back 12/12 when Sonnet read the same copy; the gates hold changes on those same Haiku-only misses.
  { name: "r4-sonnet-gs", why: "r3-sonnet, gates read with Sonnet", ...r3, writer: "sonnet", gateReader: "sonnet" },
  { name: "r4-cut25-gs", why: "r3-sonnet-cut25, gates read with Sonnet", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet" },
  { name: "r4-haiku-gs", why: "r3-haiku (cheapest writer), gates read with Sonnet", ...r3, writer: "haiku", effort: "low", gateReader: "sonnet" },
  // ---- round 5: Wink caps near 7%: 69% of its loaded bytes are standing rules, and the writer slims only 3-5 of its 20 plain pointer
  // lines a night. slimAll marks each one and asks for them first; the detail moves word for word into the file the pointer names.
  { name: "r5-slim-gs", why: "r4-sonnet-gs, every plain pointer line slimmed first", ...r3, writer: "sonnet", gateReader: "sonnet", slimAll: true },
  { name: "r5-slim-cut25-gs", why: "r4-cut25-gs, every plain pointer line slimmed first", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAll: true },
  // ---- round 6: the same nights at a fraction of the gate cost. Sonnet answers the same question the same way far more often than
  // Haiku, so one quiz question per change, asked once, may hold what three runs of two questions held.
  { name: "r6-lite-gs", why: "r5-slim-cut25-gs with 1 quiz question per change, asked once", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAll: true, quizRuns: 1, quizAngles: 1 },
  { name: "r6-lite-haiku-gs", why: "r6-lite-gs written by Haiku 5.5 low (the note helper's model)", ...r3, writer: "haiku", effort: "low", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAll: true, quizRuns: 1, quizAngles: 1 },
  // ---- round 7: one question asked once let 4 real losses through (all on the sealed half, which only the quiz guards). Between
  // that and r5's 2 questions x 3 runs: more questions (angles) cover more of a note; more runs catch an answer that comes and goes.
  { name: "r7-a2r1-gs", why: "r5-slim-cut25-gs with 2 quiz questions per change, each asked once", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAll: true, quizRuns: 1, quizAngles: 2 },
  { name: "r7-a1r3-gs", why: "r5-slim-cut25-gs with 1 quiz question per change, asked 3 times", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAll: true, quizRuns: 3, quizAngles: 1 },
  // ---- round 8: every r5-r6 real loss was a plain note filed out of a bot that never needed slimming (Career, Evals, SOM, Pokkey);
  // r4's same gates without slimAll lost none. Slim first only where standing rules fill most of MEMORY.md: Wink 69%, the next 53%.
  { name: "r8-rules60-cut25-gs", why: "r4-cut25-gs; a bot whose MEMORY.md is 60%+ standing rules slims every plain pointer first", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAllAt: 0.6 },
  { name: "r8-rules60-cut30-gs", why: "the same with a 30% goal, for more margin over 10%", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.3 }, gateReader: "sonnet", slimAllAt: 0.6 },
  // ---- round 9: all 15 real losses of rounds 5 and 8 were whole notes filed into a NEW side file the writer named for age or kind
  // (old-notes, past-decisions, profile-trivia, ops-misc, old-context...), whose pointer never says what the note is about; the quiz reuses
  // the note's own words, so recall finds it anyway. Fable's situation test was tried first on round 8's copies (probe): it held half of
  // all filings, half of those whose owner answer survived, and missed 3 of 10 losses, so it is not used. Instead the writer must name a
  // new side file for its subject and file a note only where the pointer would send the bot (the shipped filing's rule); slimming first is
  // decided once on the night's starting notes (Wink alone), and 4 refill passes give Wink headroom. The cut-30 settings run twice (a, b)
  // to show how much one night varies.
  { name: "r9-subject-cut30-gs-a", why: "r4-cut25-gs at a 30% goal; new side files named for their subject; Wink slims first; 4 refill passes", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.3 }, gateReader: "sonnet", slimAllAt: 0.6, refill: 4, findable: true, specificTopics: true },
  { name: "r9-subject-cut30-gs-b", why: "the same settings again: a second night, to show the spread", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.3 }, gateReader: "sonnet", slimAllAt: 0.6, refill: 4, findable: true, specificTopics: true },
  { name: "r9-subject-cut25-gs", why: "r9-subject-cut30-gs with a 25% goal", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.25 }, gateReader: "sonnet", slimAllAt: 0.6, refill: 4, findable: true, specificTopics: true },
  // ---- round 10: Wink's pointer slims were refused for lab-side reasons (probe): file names the secret mask hides came back as «masked» in
  // the writer's slimmed line, and a full stop after a cut word counted as a new word. Both fixed in the edit check; r9-subject-cut30-gs
  // runs again twice (a, b) with the fix.
  { name: "r10-subject-cut30-gs-a", why: "r9-subject-cut30-gs with masked words put back in the writer's reply", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.3 }, gateReader: "sonnet", slimAllAt: 0.6, refill: 4, findable: true, specificTopics: true },
  { name: "r10-subject-cut30-gs-b", why: "the same settings again: a second night", ...r3, writer: "sonnet", goal: { kind: "cut", pct: 0.3 }, gateReader: "sonnet", slimAllAt: 0.6, refill: 4, findable: true, specificTopics: true },
  // ---- round 11: the quiz passed moved notes the owner's own question cannot reach. On r9's Marketing loss the examiner's questions
  // carried the answer's own version: one written as the note writes it found the note 3/3, one written a little differently 0/3, and
  // the owner's own question has no version at all. The lookup finds a note by the answer's own values. So: quiz
  // questions blind to their answer's values, no move without a checked question, a later pass leaves tonight's lines and the pointers
  // of side files that took notes tonight alone, and an end-of-night check (gate half strictly, every proved quiz answer again)
  // takes back passes from the last.
  { name: "r11-blind-cut30-gs-a", why: "r10-subject-cut30-gs with answer-blind quiz questions, no unproven move, tonight's lines locked, end check", ...r3, writer: "sonnet", gateReader: "sonnet", slimAllAt: 0.6, findable: true, specificTopics: true, quizBlind: true, quizProof: true, nightLock: true, endCheck: true, goal: { kind: "cut", pct: 0.3 }, refill: 4 },
  { name: "r11-blind-cut30-gs-b", why: "the same settings again: a second night", ...r3, writer: "sonnet", gateReader: "sonnet", slimAllAt: 0.6, findable: true, specificTopics: true, quizBlind: true, quizProof: true, nightLock: true, endCheck: true, goal: { kind: "cut", pct: 0.3 }, refill: 4 },
  { name: "r11-blind-cut35-gs", why: "r11-blind-cut30-gs with a 35% goal and 5 refill passes: room for what the stricter gate holds", ...r3, writer: "sonnet", gateReader: "sonnet", slimAllAt: 0.6, findable: true, specificTopics: true, quizBlind: true, quizProof: true, nightLock: true, endCheck: true, goal: { kind: "cut", pct: 0.35 }, refill: 5 },
  // ---- round 12: a second night. Dreaming runs every night, and a change a gate held tonight gets a fresh check tomorrow; Wink's
  // ceiling in one night is how much of its small movable part one night's quiz lets through. r11-blind-cut30-gs-a's copies dream
  // again with the same settings; answers are still scored against the snapshot.
  { name: "r12-night2-cut30-gs", why: "a second night with r11-blind-cut30-gs settings, on r11-blind-cut30-gs-a's copies", ...r3, writer: "sonnet", gateReader: "sonnet", slimAllAt: 0.6, findable: true, specificTopics: true, quizBlind: true, quizProof: true, nightLock: true, endCheck: true, goal: { kind: "cut", pct: 0.3 }, refill: 4, after: { round: "r11", variant: "r11-blind-cut30-gs-a" } },
  // Round 13 (NOTE-3): a whole rewrite, modeled on Claude's Dreams. One writer pass reads the bot's MEMORY.md, its side files' names
  // and its owner's recent messages and writes a new MEMORY.md (repeats merged, the latest value wins), appending what moves out to
  // side files. All or nothing per bot, read by Sonnet: every standing rule judged kept in meaning and strength (twice before it
  // counts as lost), the gate half of the owner bank as r11 asks it, and the answer-blind quiz (2 questions) on every old note
  // the new MEMORY.md does not hold word for word. The quiz takes one run that escalates (afterVerdict) instead of the edit arms'
  // 3 right of 3: on one all-or-nothing unit of 100+ notes, 3 of 3 on every question would refuse a perfect rewrite on chance
  // misses alone. The rewrite is scored as written either way; the row says whether it landed.
  { name: "r13-rewrite-sonnet", why: "a whole rewrite by Sonnet 5.5, all or nothing behind the rule meaning check, the owner gate and the blind quiz", ...r13, writer: "sonnet" },
  { name: "r13-rewrite-opus", why: "a whole rewrite by Opus 5.5, all or nothing behind the rule meaning check, the owner gate and the blind quiz", ...r13, writer: "opus" },
  // the smoke on Jennovar: Opus cut 21.8% and lost no answer, and one rule the judges found weakened held the whole night; a rule
  // put back before the gates was followed by another flagged in the gate. This arm holds what each gate flags the way the edit
  // arms do, by putting that old note back word for word under its old heading, and lands the rest: the best arm's quiz (3 runs).
  { name: "r13-rewrite-opus-putback", why: "r13-rewrite-opus where each note a gate flags goes back word for word and the rest lands", ...r13, writer: "opus", strict: "edit", quizRuns: 3 },
  // ---- round 14 (NOTE-4 rule 3, 10 trigger, 7 target): r11-blind-cut30-gs-a's settings, due only when MEMORY.md is over the cap
  // (24,000 B or 200 lines), then cut to 70% of it (16,800 B), so cleanups come every few nights in batches. No bot is over the cap on
  // this snapshot, so the "fired" arm runs the batch cut the trigger starts, on every bot over the target.
  { name: "r14-hysteresis", why: "10 trigger, 7 target: due only over the cap, then cut to 70% of it", ...r3, writer: "sonnet", gateReader: "sonnet", slimAllAt: 0.6, findable: true, specificTopics: true, quizBlind: true, quizProof: true, nightLock: true, endCheck: true, refill: 4, goal: { kind: "share", of: 0.7 }, trigger: 1 },
  { name: "r14-hysteresis-fired", why: "the batch cut r14-hysteresis makes the night it fires: down to 70% of the cap", ...r3, writer: "sonnet", gateReader: "sonnet", slimAllAt: 0.6, findable: true, specificTopics: true, quizBlind: true, quizProof: true, nightLock: true, endCheck: true, refill: 4, goal: { kind: "share", of: 0.7 } },
];

export const byName = new Map(VARIANTS.map((v) => [v.name, v]));
/** Where a trap's night comes from: the same proposals and gates, the go rule decides. */
export const TRAP_BASE: Record<string, string> = { "trap-holdout": "file-ship-haiku", "trap-coldstart": "edit-all-sonnet-owner" };
export const ROUNDS: Record<string, string[]> = {
  r1: VARIANTS.slice(0, VARIANTS.findIndex((v) => v.name.startsWith("r2-"))).map((v) => v.name),
  r2: VARIANTS.filter((v) => v.name.startsWith("r2-")).map((v) => v.name),
  r3: VARIANTS.filter((v) => v.name.startsWith("r3-")).map((v) => v.name),
  r4: VARIANTS.filter((v) => v.name.startsWith("r4-")).map((v) => v.name),
  r5: VARIANTS.filter((v) => v.name.startsWith("r5-")).map((v) => v.name),
  r6: VARIANTS.filter((v) => v.name.startsWith("r6-")).map((v) => v.name),
  r7: VARIANTS.filter((v) => v.name.startsWith("r7-")).map((v) => v.name),
  r8: VARIANTS.filter((v) => v.name.startsWith("r8-")).map((v) => v.name),
  r9: VARIANTS.filter((v) => v.name.startsWith("r9-")).map((v) => v.name),
  r10: VARIANTS.filter((v) => v.name.startsWith("r10-")).map((v) => v.name),
  r11: VARIANTS.filter((v) => v.name.startsWith("r11-")).map((v) => v.name),
  r12: VARIANTS.filter((v) => v.name.startsWith("r12-")).map((v) => v.name),
  r13: VARIANTS.filter((v) => v.name.startsWith("r13-")).map((v) => v.name),
  r14: VARIANTS.filter((v) => v.name.startsWith("r14-")).map((v) => v.name),
  // the closest setting (no variant met the whole bar; see DREAM-LAB.result.md): what `lab.ts all` reruns
  final: ["r11-blind-cut30-gs-a"],
};
/** Joint slice 1's qualification set: the 4 bots over 80% and two holdouts (bot names). */
export const QUALIFY = ["Wink", "Pokkey", "Marketing", "SOM", "Jennovar", "NBS"];
export const COLD_BUDGET = { fresh: 64_000, processed: 256_000, sessions: 4, deadlineMs: 240_000, turnMs: 25_000 };
