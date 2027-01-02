import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { z } from "zod";

import { retryingBusy, writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { ThreadId } from "./contracts.ts";
import { redactSecretsInText } from "./redact.ts";
import { ASK_LIMITS, ASK_UPDATE_STATUSES, askKeySchema, askPartSchema, clippedAskTitle, isOpenAsk, lastAskIdOf, taskAskSchema, type TaskAsk } from "./task-asks.ts";

export const TASK_STATE_DIR = join(DATA_DIR, "task-state");
export const TASK_STATE_MAX_BYTES = 16_384;
// open asks ride outside the 16 KiB budget; this only stops a runaway file from being read whole
const TASK_STATE_READ_MAX_BYTES = 8 * 1024 * 1024;

const LIMITS = {
  id: 160,
  goal: 500,
  step: 200,
  completed: 300,
  ref: 500,
  note: 300,
  label: 200,
  nextAction: 300,
  plan: 20,
  completedItems: 30,
  evidence: 30,
  artifacts: 20,
  blockers: 10,
} as const;

const idSchema = z.string().min(1).max(LIMITS.id).regex(/^[A-Za-z0-9_-]+$/);
const planItemSchema = z.object({
  step: z.string().min(1).max(LIMITS.step),
  status: z.enum(["pending", "active", "done", "skipped"]),
}).strict();
const completedItemSchema = z.object({
  note: z.string().min(1).max(LIMITS.completed),
  at: z.number().int().nonnegative(),
}).strict();
const evidenceItemSchema = z.object({
  kind: z.enum(["message", "tool", "file", "url"]),
  ref: z.string().min(1).max(LIMITS.ref),
  note: z.string().min(1).max(LIMITS.note).optional(),
}).strict();
const artifactItemSchema = z.object({
  ref: z.string().min(1).max(LIMITS.ref),
  label: z.string().min(1).max(LIMITS.label),
}).strict();
const blockerItemSchema = z.object({
  kind: z.enum(["approval", "login", "input", "engine"]),
  note: z.string().min(1).max(LIMITS.note),
  /** raised by the running turn, not saved by the bot; the turn's end clears it */
  request: z.literal(true).optional(),
  cardId: idSchema.optional(),
}).strict();

const taskResumePacketSchema = z.object({
  v: z.literal(1),
  threadId: idSchema,
  botId: idSchema,
  goal: z.string().min(1).max(LIMITS.goal),
  plan: z.array(planItemSchema).max(LIMITS.plan),
  completed: z.array(completedItemSchema).max(LIMITS.completedItems),
  evidence: z.array(evidenceItemSchema).max(LIMITS.evidence),
  artifacts: z.array(artifactItemSchema).max(LIMITS.artifacts),
  blockers: z.array(blockerItemSchema).max(LIMITS.blockers),
  nextAction: z.string().max(LIMITS.nextAction),
  /** newest instruction, and the one the newest completion settled */
  instructionId: idSchema.optional(),
  settledInstructionId: idSchema.optional(),
  /** next action the newest instruction implied; a nextAction that differs was set on purpose */
  instructionAction: z.string().max(LIMITS.nextAction).optional(),
  /** instruction a bot-set nextAction belongs to; the action stays until the bot changes it */
  nextActionInstructionId: idSchema.optional(),
  /** goal the newest instruction seeded; absent once the bot claimed the goal */
  instructionGoal: z.string().max(LIMITS.goal).optional(),
  /** the single step the newest instruction seeded; absent once the bot claimed the plan */
  instructionStep: z.string().max(LIMITS.step).optional(),
  updatedAt: z.number().int().nonnegative(),
  updatedBy: z.enum(["harness", "bot"]),
  flushReason: z.enum([
    "turn-end",
    "progress",
    "approval",
    "stop",
    "engine-switch",
    "crash",
    "pre-compaction",
    "shutdown",
  ]),
  lastEventId: idSchema.optional(),
  turnsAtWrite: z.number().int().nonnegative(),
  asks: z.array(taskAskSchema).optional(),
  lastAskId: z.number().int().nonnegative().optional(),
}).strict();

export type TaskResumePacket = z.output<typeof taskResumePacketSchema> & { checkedAt?: Record<string, number> };
type TaskArtifact = z.output<typeof artifactItemSchema>;

export interface TaskStateOptions {
  dir?: string;
}

function clean(value: string, max: number, instruction = false): string {
  const text = redactSecretsInText(value.trim());
  if (!instruction || text.length <= max) return text.slice(0, max);
  const head = text.slice(0, Math.floor(max / 2)).replace(/[\uD800-\uDBFF]$/, "");
  return head + "…" + text.slice(head.length + 1 - max).replace(/^[\uDC00-\uDFFF]/, "");
}

function taskStatePath(threadId: ThreadId, dir: string): string {
  const checked = idSchema.safeParse(threadId);
  if (!checked.success) throw new Error("invalid task thread id");
  return join(dir, `${checked.data}.json`);
}

export function normalize(packet: TaskResumePacket): TaskResumePacket {
  const normalized: TaskResumePacket = {
    v: 1,
    threadId: clean(packet.threadId, LIMITS.id),
    botId: clean(packet.botId, LIMITS.id),
    goal: clean(packet.goal, LIMITS.goal, packet.goal === packet.instructionGoal),
    plan: packet.plan.slice(-LIMITS.plan).flatMap((item) => {
      const step = clean(item.step, LIMITS.step, item.step === packet.instructionStep);
      return step ? [{ step, status: item.status }] : [];
    }),
    completed: packet.completed.slice(-LIMITS.completedItems).flatMap((item) => {
      const note = clean(item.note, LIMITS.completed);
      return note ? [{ note, at: Math.max(0, Math.trunc(item.at)) }] : [];
    }),
    evidence: packet.evidence.slice(-LIMITS.evidence).flatMap((item) => {
      const ref = clean(item.ref, LIMITS.ref);
      const note = item.note ? clean(item.note, LIMITS.note) : undefined;
      if (!ref) return [];
      const entry: TaskResumePacket["evidence"][number] = { kind: item.kind, ref };
      if (note) entry.note = note;
      return [entry];
    }),
    artifacts: packet.artifacts.slice(-LIMITS.artifacts).flatMap((item) => {
      const ref = clean(item.ref, LIMITS.ref);
      const label = clean(item.label, LIMITS.label);
      return ref && label ? [{ ref, label }] : [];
    }),
    blockers: packet.blockers.slice(-LIMITS.blockers).flatMap((item) => {
      const note = clean(item.note, LIMITS.note);
      if (!note) return [];
      const entry: TaskResumePacket["blockers"][number] = { kind: item.kind, note };
      if (item.request) entry.request = true;
      if (item.cardId) entry.cardId = item.cardId;
      return [entry];
    }),
    nextAction: clean(packet.nextAction, LIMITS.nextAction, packet.nextAction === packet.instructionAction),
    updatedAt: Math.max(0, Math.trunc(packet.updatedAt)),
    updatedBy: packet.updatedBy,
    flushReason: packet.flushReason,
    turnsAtWrite: Math.max(0, Math.trunc(packet.turnsAtWrite)),
  };
  const lastEventId = packet.lastEventId ? clean(packet.lastEventId, LIMITS.id) : undefined;
  if (lastEventId) normalized.lastEventId = lastEventId;
  const instructionId = packet.instructionId ? clean(packet.instructionId, LIMITS.id) : undefined;
  if (instructionId) normalized.instructionId = instructionId;
  const settledId = packet.settledInstructionId ? clean(packet.settledInstructionId, LIMITS.id) : undefined;
  if (settledId) normalized.settledInstructionId = settledId;
  const instructionAction = packet.instructionAction ? clean(packet.instructionAction, LIMITS.nextAction, true) : undefined;
  if (instructionAction) normalized.instructionAction = instructionAction;
  const nextActionInstructionId = packet.nextActionInstructionId ? clean(packet.nextActionInstructionId, LIMITS.id) : undefined;
  if (nextActionInstructionId) normalized.nextActionInstructionId = nextActionInstructionId;
  const instructionGoal = packet.instructionGoal ? clean(packet.instructionGoal, LIMITS.goal, true) : undefined;
  if (instructionGoal) normalized.instructionGoal = instructionGoal;
  const instructionStep = packet.instructionStep ? clean(packet.instructionStep, LIMITS.step, true) : undefined;
  if (instructionStep) normalized.instructionStep = instructionStep;
  const asks = packet.asks?.flatMap((item) => {
    const ask = clean(item.ask, ASK_LIMITS.ask);
    const ref = item.ref ? clean(item.ref, ASK_LIMITS.ref) : "";
    const choices = item.choices ? clean(item.choices, ASK_LIMITS.ref) : "";
    if (!ask) return [];
    const at = Math.max(0, Math.trunc(item.at));
    const kept: TaskAsk = {
      id: item.id, ask, status: item.status, ...(ref ? { ref } : {}), ...(item.kind ? { kind: item.kind } : {}), ...(choices ? { choices } : {}),
      ...(item.until !== undefined ? { until: Math.max(0, Math.trunc(item.until)) } : {}), ...(item.shown !== undefined ? { shown: Math.max(0, Math.trunc(item.shown)) } : {}),
      at, changedAt: Math.max(0, Math.trunc(item.changedAt)),
    };
    if (item.key) kept.key = item.key;
    if (item.matchKey) kept.matchKey = item.matchKey;
    const parts = item.parts?.flatMap((part) => {
      const words = clean(part.ask, ASK_LIMITS.ask);
      const partRef = part.ref ? clean(part.ref, ASK_LIMITS.ref) : "";
      return words ? [{ ask: words, status: part.status, ...(partRef ? { ref: partRef } : {}), ...(part.until !== undefined ? { until: Math.max(0, Math.trunc(part.until)) } : {}), changedAt: Math.max(0, Math.trunc(part.changedAt)) }] : [];
    });
    if (parts?.length) kept.parts = parts;
    return [kept];
  });
  if (asks?.length) normalized.asks = asks;
  const lastAskId = lastAskIdOf(packet);
  if (lastAskId) normalized.lastAskId = lastAskId;
  return taskResumePacketSchema.parse(normalized);
}

export function serializeBounded(packet: TaskResumePacket): string {
  const bounded = structuredClone(packet);
  const pruneOrder = ["completed", "evidence", "artifacts", "plan", "blockers"] as const;
  const budgeted = () => Buffer.byteLength(JSON.stringify({ ...bounded, asks: bounded.asks?.filter((ask) => !isOpenAsk(ask)) }, null, 2), "utf8");
  while (budgeted() > TASK_STATE_MAX_BYTES) {
    const closedAsk = bounded.asks?.findIndex((ask) => !isOpenAsk(ask)) ?? -1;
    if (closedAsk >= 0) {
      bounded.asks?.splice(closedAsk, 1);
      continue;
    }
    const removable = pruneOrder.filter((candidate) => bounded[candidate].length > 1);
    const candidates = removable.length
      ? removable
      : pruneOrder.filter((candidate) => bounded[candidate].length > 0);
    const key = candidates.sort(
      (left, right) =>
        Buffer.byteLength(JSON.stringify(bounded[right]), "utf8") -
        Buffer.byteLength(JSON.stringify(bounded[left]), "utf8"),
    )[0];
    if (!key) throw new Error("task state exceeds its storage limit");
    bounded[key].shift();
  }
  return JSON.stringify(bounded, null, 2);
}

// a sha256 hex digest and its newline
const MARK_BYTES = 65;
const stagedPath = (path: string): string => `${path}.staged`;

// Older builds reject unknown ask fields, so promise kinds and full-word keys live beside the packet.
const marksPath = (path: string): string => path.replace(/\.json$/, ".promises.json");
export const orderPath = (threadId: ThreadId, dir: string): string => taskStatePath(threadId, dir).replace(/\.json$/, ".order.json");
export { clean as cleanTaskText, fileText as taskFileText };
const marksSchema = z.record(z.string(), z.union([
  z.number().transform((at) => ({ at, promise: true as const, key: undefined })),
  z.object({ at: z.number(), key: askKeySchema, promise: z.literal(true).optional() }),
]));
type PromiseMarks = z.output<typeof marksSchema>;
const markOf = (ask: TaskAsk): z.input<typeof marksSchema>[string] => {
  if (!ask.key) return ask.at;
  return ask.kind === "promise" ? { at: ask.at, key: ask.key, promise: true } : { at: ask.at, key: ask.key };
};
// A staged rename can share the saved ask's id and creation time. Keep both versions until commit.
const matchSlot = (ask: TaskAsk) => `match:${ask.id}:${ask.changedAt}:${createHash("sha256").update(ask.ask).digest("base64url")}`;
function marksOf(asks: readonly TaskAsk[] | undefined, checkedAt?: TaskResumePacket["checkedAt"]): z.input<typeof marksSchema> {
  const marks: z.input<typeof marksSchema> = {};
  for (const [id, time] of Object.entries(checkedAt ?? {})) marks[`check:${id}`] = time;
  for (const ask of asks ?? []) {
    if (ask.kind === "promise" || ask.key) marks[ask.id] = markOf(ask);
    if (ask.matchKey) marks[matchSlot(ask)] = { at: ask.at, key: ask.matchKey };
  }
  return marks;
}

// an ask's parts ride beside it the same way, so an older build still reads the packet and keeps each ask whole
const partsPath = (path: string): string => path.replace(/\.json$/, ".parts.json");
// a later build's field on a part is dropped on read, not the part
const partsEntrySchema = z.object({ at: z.number(), parts: z.array(askPartSchema.strip()) });
type PartsFile = Record<string, z.output<typeof partsEntrySchema>>;
const partsFileOf = (asks: readonly TaskAsk[] | undefined): PartsFile => Object.fromEntries((asks ?? []).filter((ask) => ask.parts?.length).map((ask) => [ask.id, { at: ask.at, parts: ask.parts! }]));

/** A sidecar's entries that parse, each on its own, and the slots that did not; dropped is null when the file is not a JSON object. */
interface SidecarRead<T> { read: Record<string, T>; dropped: string[] | null }
const sidecarSchema = z.record(z.string(), z.unknown());

function sidecarEntries<T extends z.ZodType>(text: string, entry: T): SidecarRead<z.output<T>> {
  const read: Record<string, z.output<T>> = {};
  const dropped: string[] = [];
  try {
    const file = sidecarSchema.safeParse(JSON.parse(text));
    if (!file.success) return { read, dropped: null };
    for (const [slot, value] of Object.entries(file.data)) {
      const parsed = entry.safeParse(value);
      if (parsed.success) read[slot] = parsed.data;
      else dropped.push(slot);
    }
  } catch {
    return { read, dropped: null };
  }
  return { read, dropped };
}

function readSidecar<T extends z.ZodType>(file: string, entry: T): Record<string, z.output<T>> {
  const text = fileText(file);
  if (text === null) return {};
  const { read, dropped } = sidecarEntries(text, entry);
  if (!dropped) console.error(`task state: ${file} does not parse; read without it until the next save keeps it aside`);
  else if (dropped.length) console.error(`task state: ${file} entries that do not parse were left out: ${dropped.join(", ")}`);
  return read;
}

/** Writes a sidecar, or removes it when empty, keeping a copy aside first of a file this build cannot read whole, so its entries are never lost blind. */
function replaceSidecar(file: string, text: string, entry: z.ZodType): void {
  const current = fileText(file) ?? "";
  if (current === text) return;
  const { dropped } = sidecarEntries(current, entry);
  if (current && (!dropped || dropped.length)) {
    const aside = `${file}.unreadable-${Date.now()}`;
    retryingBusy(() => copyFileSync(file, aside));
    console.error(`task state: kept ${file} aside as ${aside}: it does not parse whole`);
  }
  if (text) writeFileAtomic(file, text, { mode: 0o600 });
  else rmSync(file, { force: true });
}

function readParts(path: string): PartsFile {
  return readSidecar(partsPath(path), partsEntrySchema);
}

function setParts(path: string, parts: PartsFile): void {
  replaceSidecar(partsPath(path), Object.keys(parts).length ? JSON.stringify(parts) : "", partsEntrySchema);
}

function readMarks(path: string): PromiseMarks {
  return readSidecar(marksPath(path), marksSchema.valueType);
}

function marked(packet: TaskResumePacket, marks: PromiseMarks, parts: PartsFile = {}): TaskResumePacket {
  // Closed asks can fall off immediately, but their check still counts for the day.
  const checks = Object.entries(marks).filter(([slot]) => slot.startsWith("check:"));
  if (checks.length) packet = { ...packet, checkedAt: Object.fromEntries(checks.map(([slot, mark]) => [slot.slice(6), mark.at])) };
  if (!packet.asks || (!Object.keys(marks).length && !Object.keys(parts).length)) return packet;
  return { ...packet, asks: packet.asks.map((ask) => {
    const mark = (slot: string) => marks[slot]?.at === ask.at ? marks[slot] : undefined;
    const found = mark(ask.id);
    const matchKey = mark(matchSlot(ask))?.key;
    const owned = parts[ask.id]?.at === ask.at ? parts[ask.id]!.parts : undefined;
    if (!found && !matchKey && !owned) return ask;
    const filed = { ...ask };
    if (found?.promise && !filed.kind) filed.kind = "promise";
    if (found?.key) filed.key = found.key;
    if (matchKey) filed.matchKey = matchKey;
    if (owned) filed.parts = owned;
    return filed;
  }) };
}

// The stage includes its header, so even byte-identical packet bodies have separate marks.
const versionOf = (raw: string) => `pending:${createHash("sha256").update(raw).digest("base64url")}:`;

function marksFor<T>(marks: Record<string, T>, raw: string): Record<string, T> {
  const current: Record<string, T> = {};
  const prefix = versionOf(raw);
  for (const [slot, mark] of Object.entries(marks)) {
    if (slot.startsWith(prefix)) current[slot.slice(prefix.length)] = mark;
    else if (!slot.startsWith("pending:")) current[slot] ??= mark;
  }
  return current;
}

function prepareMarks(path: string, raw: string, saved: TaskResumePacket, staging: boolean) {
  const committed = fileText(path) ?? "";
  const header = savedMark(committed);
  const text = staging ? header + raw : raw;
  const stored = readMarks(path);
  const storedParts = readParts(path);
  const stage = stagedRecord(path, saved.threadId, header);
  const base = committed ? recordOf(committed, saved.threadId) : null;
  const prior = base && marked(base, marksFor(stored, committed), marksFor(storedParts, committed));
  const pending = stage && marked(stage.packet, marksFor(stored, stage.text), marksFor(storedParts, stage.text));
  // An exact replay of the saved text restores that version, not a different stage's marks.
  const superseded = stage && raw === committed && stage.raw !== raw;
  const active = superseded ? prior : pending ?? prior;
  const packet = active ? marked(saved, marksSchema.parse({ ...marksOf(active.asks), ...marksOf(saved.asks, saved.checkedAt ?? active.checkedAt) }), { ...partsFileOf(active.asks), ...partsFileOf(saved.asks) }) : saved;
  const next = marksOf(packet.asks, packet.checkedAt);
  const nextParts = partsFileOf(packet.asks);
  // Identical committed bytes cannot signal a rename. The atomic sidecar replacement commits it.
  if (staging || text !== committed) {
    const kept = marksOf(prior?.asks, prior?.checkedAt);
    const keptParts = partsFileOf(prior?.asks);
    const occupied = new Set(prior?.asks?.map((ask) => ask.id));
    const keep = <T>(into: Record<string, T>, slots: Record<string, T>, id: string, prefix: string) => {
      for (const [slot, mark] of Object.entries(slots)) {
        // Older readers can still see new rows without replacing a saved row's identity.
        if (!occupied.has(id)) into[slot] = mark;
        else if (JSON.stringify(into[slot]) !== JSON.stringify(mark)) into[prefix + slot] = mark;
      }
    };
    const add = (version: string, record: TaskResumePacket) => {
      const prefix = versionOf(version);
      for (const [slot, time] of Object.entries(marksOf(undefined, record.checkedAt))) {
        if (kept[slot] !== time) kept[prefix + slot] = time;
      }
      for (const ask of record.asks ?? []) {
        keep(kept, marksOf([ask]), ask.id, prefix);
        keep(keptParts, partsFileOf([ask]), ask.id, prefix);
        occupied.add(ask.id);
      }
    };
    if (stage && pending && stage.text !== text) add(stage.text, pending);
    add(text, packet);
    setMarks(path, kept);
    setParts(path, keptParts);
  }
  return { packet, next, nextParts, text, alreadyStaged: stage?.text === text, superseded, marksPrepared: staging || text !== committed };
}

function setMarks(path: string, marks: z.input<typeof marksSchema>): void {
  const text = Object.keys(marks).length ? JSON.stringify(marks) : "";
  if (Buffer.byteLength(text, "utf8") > TASK_STATE_READ_MAX_BYTES) throw new Error("task marks exceed the read limit");
  replaceSidecar(marksPath(path), text, marksSchema.valueType);
}

function sealed(packet: TaskResumePacket, dir: string): { path: string; serialized: string; saved: TaskResumePacket } {
  const normalized = normalize(packet);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = taskStatePath(normalized.threadId, dir);
  const marks = marksOf(normalized.asks, packet.checkedAt);
  const asks = normalized.asks?.map((ask) => {
    if (ask.kind !== "promise" && !ask.key && !ask.matchKey && !ask.parts) return ask;
    const plain = { ...ask };
    if (plain.kind === "promise") delete plain.kind;
    delete plain.key;
    delete plain.matchKey;
    delete plain.parts;
    return plain;
  });
  const serialized = serializeBounded(asks ? { ...normalized, asks } : normalized);
  return { path, serialized, saved: marked(taskResumePacketSchema.parse(JSON.parse(serialized)), marksSchema.parse(marks), partsFileOf(normalized.asks)) };
}

function fileText(path: string, maxBytes = TASK_STATE_READ_MAX_BYTES): string | null {
  try {
    // a short hold (a scanner, an indexer) is waited out the way a save's rename is; a lasting one still throws
    return retryingBusy(() => {
      const status = lstatSync(path);
      if (!status.isFile() || status.isSymbolicLink() || status.size > maxBytes) return null;
      const raw = readFileSync(path, "utf8");
      return Buffer.byteLength(raw, "utf8") > maxBytes ? null : raw;
    });
  } catch (error) {
    // only a missing file is absent: a failed read taken as empty would replace its marks or drop its stage
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function recordOf(raw: string | null, threadId: ThreadId): TaskResumePacket | null {
  if (raw === null) return null;
  try {
    const parsed = taskResumePacketSchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.threadId === threadId ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Names the saved file a record is staged over: any later save changes it, so a staged file that save could not remove reads as stale. */
function savedMark(raw: string): string {
  return `${createHash("sha256").update(raw).digest("hex")}\n`;
}

function stagedRecord(path: string, threadId: ThreadId, header?: string): { text: string; raw: string; packet: TaskResumePacket } | null {
  const text = fileText(stagedPath(path), TASK_STATE_READ_MAX_BYTES + MARK_BYTES);
  if (!text || text.slice(0, MARK_BYTES) !== (header ?? savedMark(fileText(path) ?? ""))) return null;
  const raw = text.slice(MARK_BYTES);
  const packet = recordOf(raw, threadId);
  return packet && { text, raw, packet };
}

function dropStaged(path: string): void {
  try {
    rmSync(stagedPath(path), { force: true });
  } catch {
    // a leftover no longer matches the saved file, so readers skip it
  }
}

export function writeTaskResumePacket(
  packet: TaskResumePacket,
  options: TaskStateOptions = {},
): TaskResumePacket {
  const { path, serialized, saved } = sealed(packet, options.dir ?? TASK_STATE_DIR);
  return commitPacket(path, serialized, saved);
}

function commitPacket(path: string, serialized: string, saved: TaskResumePacket): TaskResumePacket {
  const prepared = prepareMarks(path, serialized, saved, false);
  writeFileAtomic(path, serialized, { mode: 0o600 });
  // An unchanged header cannot invalidate a different stage. Keep a matching one until its marks land.
  if (prepared.superseded) unlinkSync(stagedPath(path));
  try {
    setMarks(path, prepared.next);
    setParts(path, prepared.nextParts);
  } catch (error) {
    // unchanged bytes: replacing the marks is the commit itself
    if (!prepared.marksPrepared) throw error;
    // the record landed with its versioned marks already beside it, so pruning them waits for the next save
    console.error("task state: marks cleanup after a save failed; the next save prunes them", error);
  }
  if (!prepared.superseded) dropStaged(path);
  return prepared.packet;
}

/** A send's record, on disk before its dispatch but without the fsync; settleTaskResumePacket pays that after.
 * It goes beside the saved file, never over it, so a power cut cannot tear the record already saved. */
export function stageTaskResumePacket(
  packet: TaskResumePacket,
  options: TaskStateOptions = {},
): TaskResumePacket {
  const { path, serialized, saved } = sealed(packet, options.dir ?? TASK_STATE_DIR);
  const prepared = prepareMarks(path, serialized, saved, true);
  if (!prepared.alreadyStaged) writeFileSync(stagedPath(path), prepared.text, { mode: 0o600 });
  return prepared.packet;
}

export function settleTaskResumePacket(
  threadId: ThreadId,
  options: TaskStateOptions = {},
): TaskResumePacket | null {
  const path = taskStatePath(threadId, options.dir ?? TASK_STATE_DIR);
  if (!existsSync(stagedPath(path))) return null;
  const staged = stagedRecord(path, threadId);
  if (staged) return commitPacket(path, staged.raw, staged.packet);
  dropStaged(path);
  return null;
}

export function readTaskResumePacket(
  threadId: ThreadId,
  options: TaskStateOptions = {},
): TaskResumePacket | null {
  const path = taskStatePath(threadId, options.dir ?? TASK_STATE_DIR);
  const stage = stagedRecord(path, threadId);
  const raw = stage?.text ?? fileText(path);
  if (raw === null) return null;
  const packet = stage?.packet ?? recordOf(raw, threadId);
  return packet && marked(packet, marksFor(readMarks(path), raw), marksFor(readParts(path), raw));
}

export function deleteTaskResumePacket(
  threadId: ThreadId,
  options: TaskStateOptions = {},
): boolean {
  const path = taskStatePath(threadId, options.dir ?? TASK_STATE_DIR);
  const staged = existsSync(stagedPath(path));
  rmSync(stagedPath(path), { force: true });
  rmSync(marksPath(path), { force: true });
  rmSync(partsPath(path), { force: true });
  rmSync(orderPath(threadId, options.dir ?? TASK_STATE_DIR), { force: true });
  if (!existsSync(path)) return staged;
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink()) return staged;
  unlinkSync(path);
  return true;
}

/** Over-limit text is clipped to fit instead of rejected, except artifact refs which drop whole; `clipped` collects what was cut. */
export function taskStateUpdateSchema(clipped: string[]) {
  const clip = (path: string, text: string, max: number): string => {
    if (text.length <= max) return text;
    clipped.push(`${path} (${text.length} > ${max})`);
    return clipText(text, max);
  };
  const keep = <T>(path: string, items: T[], max: number, from: "first" | "last"): T[] => {
    if (items.length <= max) return items;
    clipped.push(`${path} (${items.length} > ${max})`);
    return from === "first" ? items.slice(0, max) : items.slice(-max);
  };
  const plan = z.array(z.object({
    step: z.string().trim().min(1),
    status: z.enum(["pending", "active", "done", "skipped"]),
  }).strict()).transform((items) => {
    const kept = keep("plan", items, LIMITS.plan, "first");
    const active = kept.filter((item) => item.status === "active").length;
    if (active > 1) clipped.push(`plan (${active} active > 1, later ones set to pending)`);
    let seen = false;
    return kept.map((item, index) => {
      const demote = item.status === "active" && seen;
      if (item.status === "active") seen = true;
      return { ...item, status: demote ? "pending" as const : item.status, step: clip(`plan.${index}.step`, item.step, LIMITS.step) };
    });
  });
  // Empty string clears. Whitespace-only is rejected before trim.
  const nextAction = z.string().refine(
    (value) => value === "" || /\S/.test(value),
  ).trim().transform((text) => clip("next_action", text, LIMITS.nextAction));
  const blockers = z.array(z.object({
    kind: z.enum(["login", "input", "engine"]),
    note: z.string().trim().min(1),
  }).strict()).transform((items) =>
    keep("blockers", items, LIMITS.blockers, "last").map((item, index) => ({ ...item, note: clip(`blockers.${index}.note`, item.note, LIMITS.note) })),
  );
  const artifacts = z.array(z.object({
    ref: z.string().trim().min(1),
    label: z.string().trim().min(1),
  }).strict()).transform((items) =>
    keep("artifacts", items, LIMITS.artifacts, "last").map((item, index) => {
      if (item.ref.length > LIMITS.ref) return item;
      return { ref: item.ref, label: clip(`artifacts.${index}.label`, item.label, LIMITS.label) };
    }),
  );
  const asks = z.array(z.object({
    id: z.string().trim().min(1).max(12).optional(),
    ask: z.string().trim().min(1).optional(),
    status: z.enum(ASK_UPDATE_STATUSES),
    ref: z.string().refine((value) => value === "" || /\S/.test(value)).trim().optional(),
    until: z.string().trim().min(1).max(40).optional(),
  }).strict()).transform((items) =>
    items.map((item, index) => ({
      ...item,
      ...(item.ask && item.ask.length > ASK_LIMITS.ask ? clippedAskTitle(item.ask, clip(`asks.${index}.ask`, item.ask, ASK_LIMITS.ask)) : {}),
      ...(item.ref === undefined ? {} : { ref: clip(`asks.${index}.ref`, item.ref, ASK_LIMITS.ref) }),
    })),
  );
  return z.object({
    fromBotId: z.string().min(1).max(128),
    fromThreadId: z.string().min(1).max(128),
    goal: z.string().trim().min(1).transform((text) => clip("goal", text, LIMITS.goal)).optional(),
    plan: plan.optional(),
    completed_note: z.string().trim().min(1).transform((text) => clip("completed_note", text, LIMITS.completed)).optional(),
    pause_automatic_wakes: z.literal(true).optional(),
    next_action: nextAction.optional(),
    blockers: blockers.optional(),
    artifacts: artifacts.optional(),
    asks: asks.optional(),
  }).strict().refine(
    (body) => body.goal !== undefined || body.plan !== undefined || body.completed_note !== undefined ||
      body.next_action !== undefined || body.blockers !== undefined || body.artifacts !== undefined ||
      body.asks !== undefined || body.pause_automatic_wakes === true,
    "at least one task field is required",
  );
}

/** Empty next_action clears the action. A real one is stamped to this instruction. */
export function assignTaskNextAction(packet: TaskResumePacket, nextAction: string): void {
  packet.nextAction = nextAction;
  if (nextAction === "") {
    delete packet.nextActionInstructionId;
    return;
  }
  if (packet.instructionId) packet.nextActionInstructionId = packet.instructionId;
  else delete packet.nextActionInstructionId;
}

const TASK_STATE_UPDATE_FIELDS = "goal, plan, completed_note, next_action, blockers, artifacts, asks";

function valueAt(body: unknown, path: readonly PropertyKey[]): unknown {
  let current: unknown = body;
  for (const key of path) {
    if (typeof key === "number" && Array.isArray(current)) {
      current = current[key];
      continue;
    }
    if (typeof key === "string" && typeof current === "object" && current !== null && !Array.isArray(current)) {
      if (!Object.hasOwn(current, key)) return undefined;
      current = Reflect.get(current, key);
      continue;
    }
    return undefined;
  }
  return current;
}

export function taskStateUpdateError(error: z.ZodError, body?: unknown): string {
  const issue = error.issues[0];
  let detail = "unreadable body";
  if (issue?.code === "unrecognized_keys") detail = `unknown field ${issue.keys.join(", ")}`;
  else if (issue?.code === "too_big") {
    const sent = valueAt(body, issue.path);
    const count = typeof sent === "string" || Array.isArray(sent) ? sent.length : null;
    const unit = issue.origin === "array" ? "items" : "characters";
    const field = issue.path.length ? issue.path.map(String).join(".") : "value";
    detail = count === null ? `${field}: limit ${String(issue.maximum)}` : `${field}: ${count} ${unit}, limit ${String(issue.maximum)}`;
  } else if (issue) detail = issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message;
  return `invalid task state update: ${detail.slice(0, 200)}; allowed: ${TASK_STATE_UPDATE_FIELDS}.`;
}

const CLIP_WORD_WINDOW = 40;

function pathSpanAt(text: string, index: number): { start: number; end: number } | null {
  const c = text[index];
  if (c === undefined) return null;
  let windows = false;
  let start: number | null = null;
  if (/[A-Za-z]/.test(c) && text[index + 1] === ":" && (text[index + 2] === "\\" || text[index + 2] === "/")) {
    start = index;
    windows = true;
  } else if (c === "\\" && text[index + 1] === "\\") {
    start = index;
    windows = true;
  } else if (c === "~" && text[index + 1] === "/") start = index;
  else if (c === "." && text[index + 1] === "/") start = index;
  else if (c === "." && text[index + 1] === "." && text[index + 2] === "/") start = index;
  else if ((c === "/" || c === "\\") && (index === 0 || /\s/.test(text[index - 1] ?? ""))) {
    start = index;
    windows = c === "\\";
  }
  if (start === null) return null;
  let end = start;
  while (end < text.length && !/\s/.test(text[end] ?? "")) end++;
  while (windows && end < text.length) {
    let next = end;
    let crossedLine = false;
    while (next < text.length && /\s/.test(text[next] ?? "")) {
      if (text[next] === "\n" || text[next] === "\r") { crossedLine = true; break; }
      next++;
    }
    if (crossedLine || next >= text.length) break;
    let tokenEnd = next;
    while (tokenEnd < text.length && !/\s/.test(text[tokenEnd] ?? "")) tokenEnd++;
    const token = text.slice(next, tokenEnd);
    if (!token.includes("/") && !token.includes("\\")) break;
    end = tokenEnd;
  }
  return { start, end };
}

function pathCutStart(text: string, cut: number): number | null {
  let index = 0;
  while (index < cut) {
    const span = pathSpanAt(text, index);
    if (!span) { index++; continue; }
    if (cut > span.start && cut < span.end) return span.start;
    index = span.end;
  }
  return null;
}

function clipText(text: string, max: number): string {
  let cut = text.slice(0, max - 1);
  const boundary = cut.search(/\s+\S*$/);
  if (boundary > 0 && cut.length - boundary <= CLIP_WORD_WINDOW) cut = cut.slice(0, boundary);
  else if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  const pathStart = pathCutStart(text, cut.length);
  if (pathStart !== null) return `${text.slice(0, pathStart).trimEnd()}…`;
  return `${cut.trimEnd()}…`;
}

const NETWORK_PATH = /^[\\/]{2}/;

function groundedTaskArtifact(cwd: string, ref: string, anywhere: boolean): string | null {
  // a share can block the event loop, so refuse before any fs call
  if (NETWORK_PATH.test(ref)) return null;
  try {
    if (anywhere && isAbsolute(ref)) {
      const file = realpathSync(ref);
      return !NETWORK_PATH.test(file) && statSync(file).isFile() ? file : null;
    }
    if (!cwd) return null;
    const root = realpathSync(cwd);
    const candidate = realpathSync(resolve(root, ref));
    const fromRoot = relative(root, candidate);
    if (fromRoot.startsWith("..") || isAbsolute(fromRoot) || !statSync(candidate).isFile()) return null;
    return candidate;
  } catch {
    return null;
  }
}

/** Keeps the artifacts that are files inside the task folder, or `anywhere` on this PC, resolved to their real path. */
export function groundTaskArtifacts(artifacts: TaskArtifact[], cwd: string, anywhere = false) {
  const kept: TaskArtifact[] = [];
  const dropped: string[] = [];
  for (const artifact of artifacts) {
    if (artifact.ref.length > LIMITS.ref) { dropped.push(artifact.ref); continue; }
    const ref = groundedTaskArtifact(cwd, artifact.ref, anywhere);
    if (ref) kept.push({ ref, label: artifact.label });
    else dropped.push(artifact.ref);
  }
  return { kept, dropped };
}

/** One line for the bot when an update saved with something clipped or dropped. Empty on a clean save. */
export function taskStateNotice(clipped: string[], dropped: string[], cwd: string, anywhere = false): string {
  const parts: string[] = [];
  if (clipped.length) parts.push(`Clipped to fit: ${clipped.join(", ")}.`);
  if (dropped.length) parts.push(`Dropped artifacts that are not files ${anywhere ? "on this PC" : `inside ${cwd}`}: ${dropped.join(", ")}.`);
  return parts.join(" ");
}
