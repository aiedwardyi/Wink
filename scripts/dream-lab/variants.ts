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
];

export const byName = new Map(VARIANTS.map((v) => [v.name, v]));
/** Where a trap's night comes from: the same proposals and gates, the go rule decides. */
export const TRAP_BASE: Record<string, string> = { "trap-holdout": "file-ship-haiku", "trap-coldstart": "edit-all-sonnet-owner" };
export const ROUNDS: Record<string, string[]> = {
  r1: VARIANTS.slice(0, VARIANTS.findIndex((v) => v.name.startsWith("r2-"))).map((v) => v.name),
  r2: VARIANTS.filter((v) => v.name.startsWith("r2-")).map((v) => v.name),
  r3: VARIANTS.filter((v) => v.name.startsWith("r3-")).map((v) => v.name),
  r4: VARIANTS.filter((v) => v.name.startsWith("r4-")).map((v) => v.name),
};
/** Joint slice 1's qualification set: the 4 bots over 80% and two holdouts (bot names). */
export const QUALIFY = ["Wink", "Pokkey", "Marketing", "SOM", "Jennovar", "NBS"];
export const COLD_BUDGET = { fresh: 64_000, processed: 256_000, sessions: 4, deadlineMs: 240_000, turnMs: 25_000 };
