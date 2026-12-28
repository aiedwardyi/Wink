import { createHash } from "node:crypto";

import { z } from "zod";

import { newId } from "./contracts.ts";
import { redactSecretsInText } from "./redact.ts";
import { githubSchedule, githubText } from "./github-schedule.ts";
import { dayWords, intervalWords } from "./schedule-words.ts";
import { parseJson, schemaIssue, type JsonObject, type JsonValue } from "./schema.ts";
import {
  nextOccurrence,
  type Routine,
  type RoutineInput,
  type RoutineManager,
  type RoutineRequestCommit,
  type RoutineSchedule,
} from "./routines.ts";
import type {
  RoutineRequestCardData,
  RoutineRequestChanges,
  RoutineRequestDefinition,
  RoutineRequestOperation,
  RoutineRequestRunOn,
  RoutineRequestSchedule,
} from "../shared/routine-request.ts";

const WEEKDAY_NUMBER = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
} as const;

const RFC3339_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/i;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ROUTINE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ACTION_COPY = {
  create: { title: "Schedule", detail: "Create routine" },
  update: { title: "Update", detail: "Update routine" },
  pause: { title: "Pause", detail: "Pause routine" },
  resume: { title: "Resume", detail: "Resume routine" },
  run_now: { title: "Run now", detail: "Run routine now" },
  delete: { title: "Delete", detail: "Delete routine" },
} as const satisfies Record<RoutineRequestOperation["action"], { title: string; detail: string }>;
const ROUTINE_REQUEST_FINGERPRINT_VERSION = 1 as const;
const jsonObjectSchema = z.record(z.string(), z.custom<JsonValue>());

const routineToolScheduleSchema = z.discriminatedUnion("type", [
  githubSchedule,
  z.object({ type: z.literal("once"), at: z.string().max(64) }).strict(),
  z.object({
    type: z.literal("interval"),
    minutes: z.number(),
    weekdays: z.array(z.string().max(9)).min(1).max(7),
  }).strict(),
  z.object({
    type: z.literal("weekly"),
    time: z.string().max(5),
    weekdays: z.array(z.string().max(9)).min(1).max(7),
  }).strict(),
]);

const routineToolDefinitionSchema = z.object({
  name: z.string().max(80),
  instructions: z.string().max(20_000),
  schedule: routineToolScheduleSchema,
  runOn: z.enum(["maus", "cloud"]).optional(),
  durationMinutes: z.number().optional(),
}).strict();

const routineToolChangesSchema = routineToolDefinitionSchema.partial().refine(
  (changes) => Object.values(changes).some((value) => value !== undefined),
  "Choose at least one routine field to update",
);

const routineProposalSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), routine: routineToolDefinitionSchema }).strict(),
  z.object({ action: z.literal("update"), routineId: z.string().max(128), changes: routineToolChangesSchema }).strict(),
  z.object({ action: z.literal("pause"), routineId: z.string().max(128) }).strict(),
  z.object({ action: z.literal("resume"), routineId: z.string().max(128) }).strict(),
  z.object({ action: z.literal("run_now"), routineId: z.string().max(128) }).strict(),
  z.object({ action: z.literal("delete"), routineId: z.string().max(128) }).strict(),
]);

const storedWeekdaysSchema = z.array(z.number().int().min(0).max(6)).min(1).max(7).refine(
  (weekdays) => new Set(weekdays).size === weekdays.length,
  "Stored routine weekdays must be unique",
);
const storedScheduleSchema = z.discriminatedUnion("type", [
  githubSchedule,
  z.object({ type: z.literal("once"), at: z.number().int().nonnegative() }).strict(),
  z.object({
    type: z.literal("interval"),
    minutes: z.number().int().positive(),
    weekdays: storedWeekdaysSchema,
  }).strict(),
  z.object({
    type: z.literal("daily"),
    time: z.string().regex(TIME),
    weekdays: storedWeekdaysSchema,
  }).strict(),
]);
const storedDefinitionSchema = z.object({
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().min(1).max(20_000),
  schedule: storedScheduleSchema,
  runOn: z.enum(["maus", "cloud"]),
  durationMinutes: z.number().int().positive().optional(),
}).strict();
const storedChangesSchema = storedDefinitionSchema.partial().refine(
  (changes) => Object.values(changes).some((value) => value !== undefined),
  "Stored routine update must change at least one field",
);
const storedManageBase = {
  routineId: z.string().regex(ROUTINE_ID),
  expectedUpdatedAt: z.number().int().nonnegative(),
};
const storedOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), routine: storedDefinitionSchema }).strict(),
  z.object({ action: z.literal("update"), ...storedManageBase, changes: storedChangesSchema }).strict(),
  z.object({ action: z.literal("pause"), ...storedManageBase }).strict(),
  z.object({ action: z.literal("resume"), ...storedManageBase }).strict(),
  z.object({ action: z.literal("run_now"), ...storedManageBase }).strict(),
  z.object({ action: z.literal("delete"), ...storedManageBase }).strict(),
]);
const routineRequestCardDataSchema = z.object({
  version: z.literal(1),
  requestId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  createdAt: z.number().int().nonnegative(),
  operation: storedOperationSchema,
  webhook: z.literal(true).optional(),
  requestedBy: z.array(z.string().min(1)).optional(),
  appliedAt: z.number().int().nonnegative().optional(),
  resultId: z.string().min(1).max(128).optional(),
  elsewhere: z.literal(true).optional(),
  atOnce: z.literal(true).optional(),
}).strict();

type RoutineToolScheduleInput = z.infer<typeof routineToolScheduleSchema>;
export type RoutineToolDefinitionInput = z.infer<typeof routineToolDefinitionSchema>;
type RoutineToolChangesInput = z.infer<typeof routineToolChangesSchema>;
export type RoutineProposalInput = z.input<typeof routineProposalSchema>;
type ParsedRoutineProposal = z.output<typeof routineProposalSchema>;

export interface RoutineRequestOptionCard {
  title: string;
  subtitle: string;
  options: string[];
  answered?: string;
  dismissed?: boolean;
  requestId?: string;
  tool?: string;
  held?: string;
  routineRequest?: RoutineRequestCardData;
}

export interface RoutineRequestMessage {
  id: string;
  /** Room cards only: the member that asked. */
  from?: { botId: string };
  card?: RoutineRequestOptionCard;
}

/** By routine, or by its whole ask for a new one. */
export type RoutineAsks = Map<string, { ask: string; result: Promise<RoutineProposalResult> }>;

/** Kept narrow so the domain can be tested without constructing the full app store. */
export interface RoutineRequestStore {
  bot?(id: string): object | null;
  optionRows(threadId: string): readonly RoutineRequestMessage[];
  appendMessage(
    threadId: string,
    message: {
      role: "bot";
      kind: "options";
      card: RoutineRequestOptionCard;
      from?: { botId: string; name: string; color: string };
    },
  ): RoutineRequestMessage;
  patchMessage(
    threadId: string,
    messageId: string,
    patch: { card: RoutineRequestOptionCard },
  ): RoutineRequestMessage | null;
}

export interface RoutineRequestServiceOptions {
  roomRequesters?: (botId: string, threadId: string) => string[];
  store: RoutineRequestStore;
  routines: RoutineManager;
  now?: () => number;
  timeZone?: () => string;
  /** Harness-owned readiness check for proposals that would execute in cloud. */
  cloudReady?: () => Promise<{ ready: boolean; reason?: string }>;
  /** Revalidates conversation ownership and capacity synchronously, directly
   * before the card append. This closes races across an async cloud probe. */
  canPersist?: (
    botId: string,
    threadId: string,
  ) => { ok: true } | { ok: false; status: number; error: string };
}

export interface ProposeRoutineRequestArgs {
  webhook?: true;
  /** The person typed the ask in this chat: anything but a deletion is done without a Confirm. */
  atOnce?: boolean;
  /** The cards the same line already got in this turn. */
  asks?: RoutineAsks;
  botId: string;
  threadId: string;
  /** Untrusted model output; normalized by routineProposalSchema in propose(). */
  proposal: unknown;
  /** Room cards retain the member attribution used by every other bot message. */
  from?: { botId: string; name: string; color: string };
}

export interface RoutineProposalResult {
  requestId: string;
  messageId: string;
  title: string;
  /** Short response returned to the proposing agent. */
  summary: string;
  /** Exact approval text persisted in the card. */
  detail: string;
  nextRunAt: number | null;
  timeZone: string;
  applied?: true;
}

interface RoutineCardCopy {
  title: string;
  summary: string;
  detail: string;
  nextRunAt: number | null;
  tool: "schedule_routine" | "manage_routine";
}

export type ResolveRoutineRequestResult =
  | { claimed: false; state: "not_found" }
  | { claimed: true; state: "invalid"; error: string; status: number }
  | { claimed: true; state: "already_settled"; behavior: string }
  | { claimed: true; state: "denied" }
  | {
      claimed: true;
      state: "applied";
      action: RoutineRequestOperation["action"];
      resultId: string;
    };

class RoutineRequestError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "RoutineRequestError";
    this.status = status;
  }
}

function text(value: string, field: string, max: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new RoutineRequestError(`${field} is required`);
  if (trimmed.length > max) throw new RoutineRequestError(`${field} must be ${max.toLocaleString("en-US")} characters or fewer`);
  // This payload is hidden under the visible card fields, so the store's
  // shallow card redaction cannot reach it. Scrub before it is persisted.
  const redacted = redactSecretsInText(trimmed);
  if (redacted.length > max) {
    throw new RoutineRequestError(
      `${field} must remain ${max.toLocaleString("en-US")} characters or fewer after credentials are removed`,
    );
  }
  return redacted;
}

/** The card has one line for the name: a second one could pass for "Next run: ...". */
const oneLine = (name: string) => name.replace(/[\n\v\f\r\x85\u2028\u2029]+/g, " ");

function runOn(value: RoutineRequestRunOn | undefined): RoutineRequestRunOn {
  return value ?? "maus";
}

function duration(value: number | undefined, field = "durationMinutes"): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RoutineRequestError(`${field} must be a whole number of minutes`);
  }
  return value;
}

function normalizeSchedule(schedule: RoutineToolScheduleInput, now: number): RoutineRequestSchedule {
  if (schedule.type === "github") return schedule;
  if (schedule.type === "once") {
    const parts = RFC3339_WITH_OFFSET.exec(schedule.at);
    if (!parts) {
      throw new RoutineRequestError("One-time schedules need an RFC3339 date-time with an explicit timezone offset");
    }
    const year = Number(parts[1]);
    const month = Number(parts[2]);
    const day = Number(parts[3]);
    const hour = Number(parts[4]);
    const minute = Number(parts[5]);
    const second = Number(parts[6]);
    const offsetHour = Number(parts[7] ?? 0);
    const offsetMinute = Number(parts[8] ?? 0);
    const daysInMonth = month >= 1 && month <= 12
      ? new Date(Date.UTC(year, month, 0)).getUTCDate()
      : 0;
    if (
      day < 1 ||
      day > daysInMonth ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      offsetHour > 23 ||
      offsetMinute > 59
    ) {
      throw new RoutineRequestError("Choose a valid RFC3339 date and time");
    }
    const at = Date.parse(schedule.at);
    if (!Number.isFinite(at)) throw new RoutineRequestError("Choose a valid date and time");
    if (at <= now) throw new RoutineRequestError("The scheduled date and time must be in the future");
    return { type: "once", at };
  }
  if (schedule.type === "weekly" && !TIME.test(schedule.time)) {
    throw new RoutineRequestError("Weekly schedule time must use 24-hour HH:MM");
  }
  if (schedule.weekdays.length === 0) throw new RoutineRequestError("Choose at least one weekday");
  const weekdays = schedule.weekdays.map((day) => {
    // SAFETY: every key in WEEKDAY_NUMBER is lower-case; membership is
    // checked immediately below before the numeric value is retained.
    const number = WEEKDAY_NUMBER[day.toLowerCase() as keyof typeof WEEKDAY_NUMBER];
    if (number === undefined) throw new RoutineRequestError(`Unsupported weekday: ${day}`);
    return number;
  });
  const days = [...new Set(weekdays)].sort();
  if (schedule.type === "weekly") return { type: "daily", time: schedule.time, weekdays: days };
  duration(schedule.minutes, "The interval");
  return { type: "interval", minutes: schedule.minutes, weekdays: days };
}

function normalizeDefinition(input: RoutineToolDefinitionInput, now: number): RoutineRequestDefinition {
  const limit = duration(input.durationMinutes);
  return {
    name: text(oneLine(input.name), "name", 80),
    instructions: text(input.instructions, "instructions", 20_000),
    schedule: normalizeSchedule(input.schedule, now),
    runOn: runOn(input.runOn),
    ...(limit !== undefined ? { durationMinutes: limit } : {}),
  };
}

function normalizeChanges(input: RoutineToolChangesInput, now: number): RoutineRequestChanges {
  const changes: RoutineRequestChanges = {};
  if (input.name !== undefined) changes.name = text(oneLine(input.name), "name", 80);
  if (input.instructions !== undefined) changes.instructions = text(input.instructions, "instructions", 20_000);
  if (input.schedule !== undefined) changes.schedule = normalizeSchedule(input.schedule, now);
  if (input.runOn !== undefined) changes.runOn = runOn(input.runOn);
  if (input.durationMinutes !== undefined) changes.durationMinutes = duration(input.durationMinutes);
  return changes;
}

function routineId(value: string): string {
  if (!ROUTINE_ID.test(value)) throw new RoutineRequestError("Choose a valid routine id");
  return value;
}

function existingRoutine(manager: RoutineManager, id: string): Routine | null {
  return manager.listRoutines().find((routine) => routine.id === id) ?? null;
}

function normalizedOperation(
  manager: RoutineManager,
  validated: ParsedRoutineProposal,
  now: number,
): RoutineRequestOperation {
  if (validated.action === "create") {
    return { action: "create", routine: normalizeDefinition(validated.routine, now) };
  }
  const id = routineId(validated.routineId);
  const current = existingRoutine(manager, id);
  if (!current) throw new RoutineRequestError("That routine does not exist", 404);
  if (validated.action === "update") {
    return {
      action: "update",
      routineId: id,
      expectedUpdatedAt: current.updatedAt,
      changes: normalizeChanges(validated.changes, now),
    };
  }
  if (validated.action === "resume" && current.schedule.type === "once" && current.schedule.at <= now) {
    throw new RoutineRequestError(
      "That one-time routine's scheduled time has passed. Update it to a new future time before resuming.",
      409,
    );
  }
  return { action: validated.action, routineId: id, expectedUpdatedAt: current.updatedAt };
}

function asSchedule(schedule: RoutineRequestSchedule): RoutineSchedule {
  return "weekdays" in schedule ? { ...schedule, weekdays: [...schedule.weekdays] } : { ...schedule };
}

function nextForOperation(operation: RoutineRequestOperation, manager: RoutineManager, now: number): number | null {
  if (operation.action === "create") return nextOccurrence(asSchedule(operation.routine.schedule), now);
  const current = manager.listRoutines().find((routine) => routine.id === operation.routineId);
  if (!current) return null;
  if (operation.action === "pause" || operation.action === "delete") return null;
  if (operation.action === "run_now") return now;
  if (operation.action === "resume") return nextOccurrence(current.schedule, now);
  if (!("changes" in operation)) return null;
  if (!current.enabled) return null;
  const schedule = operation.changes.schedule ? asSchedule(operation.changes.schedule) : current.schedule;
  return nextOccurrence(schedule, now);
}

function formatInstant(at: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(at));
  } catch {
    return new Date(at).toISOString();
  }
}

function scheduleText(schedule: RoutineRequestSchedule, timeZone: string): string {
  if (schedule.type === "github") return githubText(schedule);
  if (schedule.type === "once") return `${formatInstant(schedule.at, timeZone)} (${timeZone})`;
  if (schedule.type === "interval") return intervalWords(schedule.minutes, schedule.weekdays);
  return `${dayWords(schedule.weekdays)} at ${schedule.time} (${timeZone})`;
}

/** The first lines of a card's text. They name the schedule in the time zone of the PC that made the card. */
function cardHead(action: RoutineRequestOperation["action"], name: string, when: string): string {
  return `Action: ${ACTION_COPY[action].detail}\nName: ${name}\nSchedule: ${when}`;
}

function effectiveDefinition(operation: RoutineRequestOperation, manager: RoutineManager): RoutineRequestDefinition | null {
  if (operation.action === "create") return operation.routine;
  const existing = manager.listRoutines().find((routine) => routine.id === operation.routineId);
  if (!existing) return null;
  const base: RoutineRequestDefinition = {
    name: existing.name,
    instructions: existing.prompt,
    schedule: { ...existing.schedule },
    runOn: existing.runOn,
    ...(existing.durationMinutes !== undefined ? { durationMinutes: existing.durationMinutes } : {}),
  };
  return operation.action === "update" ? { ...base, ...operation.changes } : base;
}

function cardCopy(
  operation: RoutineRequestOperation,
  manager: RoutineManager,
  timeZone: string,
  now: number,
): RoutineCardCopy {
  const definition = effectiveDefinition(operation, manager);
  const actionCopy = ACTION_COPY[operation.action];
  const actionLabel = actionCopy.title;
  const name = oneLine(redactSecretsInText(definition?.name ?? "alarm"));
  const title = `${actionLabel} “${name}”?`;
  if (!definition) {
    return {
      title,
      summary: title,
      detail: `Action: ${actionCopy.detail}\nName: ${name}`,
      nextRunAt: null,
      tool: "manage_routine",
    };
  }
  const nextRunAt = nextForOperation(operation, manager, now);
  const when = operation.action === "run_now" ? "Now" : scheduleText(definition.schedule, timeZone);
  const destination = definition.runOn === "cloud" ? "Cloud VM" : "Wink on this PC";
  const current = operation.action === "create"
    ? null
    : manager.listRoutines().find((routine) => routine.id === operation.routineId) ?? null;
  const remainsPaused = operation.action === "update" && current?.enabled === false;
  const nextDescription = nextRunAt !== null
    ? formatInstant(nextRunAt, timeZone)
    : remainsPaused
      ? "None — this alarm remains paused"
      : operation.action === "pause"
        ? "None — this alarm will be paused"
        : operation.action === "delete"
          ? "None — this alarm will be deleted"
          : definition.schedule.type === "github" ? "On the next matching event" : "None";
  const status = remainsPaused ? " · Remains paused" : "";
  // Existing routines may predate nested-card redaction. The approval still
  // shows every instruction, but credential-shaped values never travel back
  // through the bot's MCP response or into the transcript.
  const visibleInstructions = redactSecretsInText(definition.instructions);
  const durationSummary = definition.durationMinutes !== undefined ? ` · ${definition.durationMinutes} min` : "";
  return {
    title,
    summary: `${actionLabel} “${name}” · ${when} · ${destination}${durationSummary}${status}`,
    detail: [
      cardHead(operation.action, name, when),
      `Next run: ${nextDescription}`,
      `Runs on: ${destination}`,
      ...(definition.durationMinutes !== undefined ? [`Maximum duration: ${definition.durationMinutes} minutes`] : []),
      "",
      "Instructions:",
      visibleInstructions,
    ].join("\n"),
    nextRunAt,
    tool: operation.action === "create" ? "schedule_routine" : "manage_routine",
  };
}

function inputFromDefinition(definition: RoutineRequestDefinition, botId: string): RoutineInput {
  return {
    name: definition.name,
    prompt: definition.instructions,
    botId,
    runOn: definition.runOn,
    enabled: true,
    schedule: asSchedule(definition.schedule),
    ...(definition.durationMinutes !== undefined ? { durationMinutes: definition.durationMinutes } : {}),
  };
}

function updateFromChanges(changes: RoutineRequestChanges): Partial<RoutineInput> {
  const patch: Partial<RoutineInput> = {};
  if (changes.name !== undefined) patch.name = changes.name;
  if (changes.instructions !== undefined) patch.prompt = changes.instructions;
  if (changes.schedule !== undefined) patch.schedule = asSchedule(changes.schedule);
  if (changes.runOn !== undefined) patch.runOn = changes.runOn;
  if (changes.durationMinutes !== undefined) patch.durationMinutes = changes.durationMinutes;
  return patch;
}

function canonicalValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalValue);
  const parsedObject = jsonObjectSchema.safeParse(value);
  if (!parsedObject.success) return value;
  const sorted: JsonObject = {};
  for (const key of Object.keys(parsedObject.data).sort()) {
    const child = parsedObject.data[key];
    if (child !== undefined) sorted[key] = canonicalValue(child);
  }
  return sorted;
}

/** Bind exact-once recovery to the immutable card owner as well as its
 * operation. Recursive key sorting keeps old receipts valid if a future
 * schema refactor changes object construction order. */
export function routineRequestFingerprint(
  payload: Pick<RoutineRequestCardData, "version" | "requestId" | "botId" | "threadId" | "operation" | "requestedBy" | "webhook">,
  messageId: string,
): string {
  const document = parseJson(JSON.stringify({
    fingerprintVersion: ROUTINE_REQUEST_FINGERPRINT_VERSION,
    cardVersion: payload.version,
    requestId: payload.requestId,
    messageId,
    botId: payload.botId,
    threadId: payload.threadId,
    operation: payload.operation,
    ...(payload.webhook && { webhook: true }),
    requestedBy: payload.requestedBy,
  }));
  return createHash("sha256").update(JSON.stringify(canonicalValue(document))).digest("hex");
}

/** A private chat has one bot on each PC, under that PC's own id. Its card for a new routine, made on the
 * person's other PC, names an id no bot here has. The other actions are for a routine only that PC has.
 * A time of day means this PC's clock here, so such a card counts only in the time zone it names. */
function madeOnOtherPc(store: RoutineRequestStore, message: RoutineRequestMessage, payload: RoutineRequestCardData, timeZone: string): boolean {
  if (payload.operation.action !== "create" || message.from || store.bot?.(payload.botId) !== null) return false;
  const { name, schedule } = payload.operation.routine;
  return schedule.type !== "daily"
    || Boolean(message.card?.subtitle.startsWith(`${cardHead("create", redactSecretsInText(name), scheduleText(schedule, timeZone))}\n`));
}

function verifyManageSnapshot(
  operation: Exclude<RoutineRequestOperation, { action: "create" }>,
  manager: RoutineManager,
): Routine {
  const current = existingRoutine(manager, operation.routineId);
  if (!current) throw new RoutineRequestError("That routine no longer exists", 404);
  if (current.updatedAt !== operation.expectedUpdatedAt) {
    throw new RoutineRequestError(
      "That routine changed after this confirmation card was prepared. Ask the bot to review it and propose the action again.",
      409,
    );
  }
  return current;
}

function requestCommit(payload: RoutineRequestCardData, messageId: string, fingerprint = routineRequestFingerprint(payload, messageId)): RoutineRequestCommit {
  return {
    requestId: payload.requestId,
    messageId,
    botId: payload.botId,
    threadId: payload.threadId,
    action: payload.operation.action,
    webhook: payload.webhook,
    fingerprintVersion: ROUTINE_REQUEST_FINGERPRINT_VERSION,
    fingerprint,
  };
}

function revalidateOperation(operation: RoutineRequestOperation, manager: RoutineManager, now: number): void {
  const current = operation.action === "create"
    ? null
    : verifyManageSnapshot(operation, manager);
  const schedule = operation.action === "create"
    ? operation.routine.schedule
    : operation.action === "update"
      ? operation.changes.schedule
      : undefined;
  if (schedule?.type === "once" && schedule.at <= now) {
    throw new RoutineRequestError("That one-time schedule is now in the past. Ask the bot to propose a new time.", 409);
  }
  if (operation.action === "resume") {
    if (!current) throw new RoutineRequestError("That routine no longer exists", 404);
    if (current.schedule.type === "once" && current.schedule.at <= now) {
      throw new RoutineRequestError(
        "That one-time routine's scheduled time has passed. Update it to a new future time before resuming.",
        409,
      );
    }
  }
}

export class RoutineRequestService {
  private readonly roomRequesters?: RoutineRequestServiceOptions["roomRequesters"];
  private readonly store: RoutineRequestStore;
  private readonly routines: RoutineManager;
  private readonly now: () => number;
  private readonly timeZone: () => string;
  private readonly cloudReady?: () => Promise<{ ready: boolean; reason?: string }>;
  private readonly canPersist?: RoutineRequestServiceOptions["canPersist"];

  constructor(options: RoutineRequestServiceOptions) {
    this.store = options.store;
    this.roomRequesters = options.roomRequesters;
    this.routines = options.routines;
    this.now = options.now ?? Date.now;
    this.timeZone = options.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    this.cloudReady = options.cloudReady;
    this.canPersist = options.canPersist;
  }

  async propose(args: ProposeRoutineRequestArgs): Promise<RoutineProposalResult> {
    const botId = text(args.botId, "botId", 128);
    const threadId = text(args.threadId, "threadId", 128);
    const at = this.now();
    const parsedProposal = routineProposalSchema.safeParse(args.proposal);
    if (!parsedProposal.success) {
      throw new RoutineRequestError(schemaIssue(parsedProposal.error, "Invalid routine proposal"));
    }
    const operation = normalizedOperation(this.routines, parsedProposal.data, at);
    // the first card's own change moves a routine's updatedAt
    const ask = JSON.stringify({ ...operation, expectedUpdatedAt: undefined });
    const key = operation.action === "create" ? ask : operation.routineId;
    const earlier = args.asks?.get(key);
    if (earlier?.ask === ask) return earlier.result;
    const result = this.card(args, botId, threadId, operation);
    args.asks?.set(key, { ask, result });
    result.catch(() => args.asks?.delete(key));
    return result;
  }

  private async card(args: ProposeRoutineRequestArgs, botId: string, threadId: string, operation: RoutineRequestOperation): Promise<RoutineProposalResult> {
    // The guest's turn may end before the host confirms the card.
    const requestedBy = operation.action === "create" ? this.roomRequesters?.(botId, threadId) : undefined;
    await this.requireCloudReadiness(operation);
    // The readiness probe is asynchronous. Another request can edit or
    // delete the routine while it is in flight, so re-check the captured
    // revision before rendering and persisting the confirmation snapshot.
    const cardAt = this.now();
    revalidateOperation(operation, this.routines, cardAt);
    const requestId = newId();
    const payload: RoutineRequestCardData = {
      version: 1,
      requestId,
      botId,
      threadId,
      createdAt: cardAt,
      ...(args.webhook && { webhook: true }),
      ...(requestedBy?.length && { requestedBy }),
      operation,
    };
    const timeZone = this.timeZone();
    const copy = cardCopy(operation, this.routines, timeZone, cardAt);
    const messageInput: Parameters<RoutineRequestStore["appendMessage"]>[1] = {
      role: "bot",
      kind: "options",
      card: {
        title: copy.title,
        subtitle: copy.detail,
        options: ["Confirm", "Cancel"],
        requestId,
        tool: copy.tool,
        routineRequest: payload,
      },
    };
    if (args.from) messageInput.from = args.from;
    // This check and append are deliberately adjacent and synchronous. JS
    // cannot interleave another completed proposal between the capacity /
    // ownership decision and the durable transcript write.
    const persistence = this.canPersist?.(botId, threadId);
    if (persistence && !persistence.ok) {
      throw new RoutineRequestError(persistence.error, persistence.status);
    }
    const message = this.store.appendMessage(threadId, messageInput);
    const applied = args.atOnce && operation.action !== "delete" && !requestedBy?.length
      && this.resolve({ botId, threadId, requestId, behavior: "allow", atOnce: true }).state === "applied";
    return {
      requestId,
      messageId: message.id,
      title: copy.title,
      summary: copy.summary,
      detail: copy.detail,
      nextRunAt: copy.nextRunAt,
      timeZone,
      ...(applied && { applied: true }),
    };
  }

  private async requireCloudReadiness(operation: RoutineRequestOperation): Promise<void> {
    if (!this.cloudReady || operation.action === "pause" || operation.action === "delete") return;
    const definition = effectiveDefinition(operation, this.routines);
    if (definition?.runOn !== "cloud") return;
    let readiness: { ready: boolean; reason?: string };
    try {
      readiness = await this.cloudReady();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new RoutineRequestError(`Could not verify cloud readiness: ${detail}`, 503);
    }
    if (readiness.ready) return;
    throw new RoutineRequestError(
      readiness.reason?.trim() || "Cloud execution is not configured yet. Set up a cloud computer first.",
      409,
    );
  }

  /**
   * Claims a routine card even after it was settled. That distinction is
   * important: duplicate clicks must never fall through to a provider that
   * did not create the request id.
   */
  resolve(args: {
    botId: string;
    threadId: string;
    requestId: string;
    behavior: string | undefined;
    atOnce?: true;
  }): ResolveRoutineRequestResult {
    const message = this.store
      .optionRows(args.threadId)
      .find((candidate) => candidate.card?.requestId === args.requestId && candidate.card.routineRequest);
    const card = message?.card;
    const rawPayload = card?.routineRequest;
    if (!message || !card || !rawPayload) return { claimed: false, state: "not_found" };
    if (args.behavior !== "allow" && args.behavior !== "deny") {
      return {
        claimed: true,
        state: "invalid",
        error: "Routine confirmations must be confirmed or cancelled",
        status: 400,
      };
    }
    const parsedPayload = routineRequestCardDataSchema.safeParse(rawPayload);
    if (!parsedPayload.success) {
      if (card.answered) return { claimed: true, state: "already_settled", behavior: card.answered };
      const recovered = this.settleCommittedReceipt(args, message.id, card);
      if (recovered) return recovered;
      // Cancelling is always safe and must remain possible even if an older
      // persisted payload no longer passes today's schema. Otherwise that
      // durable card would own the composer forever with no escape hatch.
      if (args.behavior === "deny") {
        this.store.patchMessage(args.threadId, message.id, { card: { ...card, answered: "deny", held: undefined } });
        return { claimed: true, state: "denied" };
      }
      const detail = schemaIssue(parsedPayload.error, "This routine request is invalid");
      this.store.patchMessage(args.threadId, message.id, {
        card: { ...card, held: detail.slice(0, 500) },
      });
      return { claimed: true, state: "invalid", error: detail, status: 400 };
    }
    const payload: RoutineRequestCardData = parsedPayload.data;
    if (payload.requestId !== args.requestId) {
      const recovered = this.settleCommittedReceipt(args, message.id, card);
      if (recovered) return recovered;
      if (args.behavior === "deny") {
        this.store.patchMessage(args.threadId, message.id, { card: { ...card, answered: "deny", held: undefined } });
        return { claimed: true, state: "denied" };
      }
      return { claimed: true, state: "invalid", error: "This routine request id does not match its confirmation card", status: 400 };
    }
    if (payload.threadId !== args.threadId || (payload.botId !== args.botId && !madeOnOtherPc(this.store, message, payload, this.timeZone()))) {
      const recovered = this.settleCommittedReceipt(args, message.id, card);
      if (recovered) return recovered;
      if (args.behavior === "deny") {
        this.store.patchMessage(args.threadId, message.id, { card: { ...card, answered: "deny", held: undefined } });
        return { claimed: true, state: "denied" };
      }
      return { claimed: true, state: "invalid", error: "This routine request belongs to another conversation", status: 403 };
    }
    if (card.answered) {
      this.forgetSettledReceipt(payload, message.id);
      return { claimed: true, state: "already_settled", behavior: card.answered };
    }

    try {
      const fingerprint = routineRequestFingerprint(payload, message.id);
      const receipt = this.routines.routineRequestReceipt(payload.requestId);
      if (receipt) {
        if (
          receipt.botId !== payload.botId ||
          receipt.threadId !== payload.threadId ||
          receipt.messageId !== message.id ||
          receipt.action !== payload.operation.action ||
          receipt.fingerprintVersion !== ROUTINE_REQUEST_FINGERPRINT_VERSION ||
          receipt.fingerprint !== fingerprint
        ) {
          throw new RoutineRequestError("This routine request does not match its durable commit receipt", 409);
        }
        return this.settleApplied(
          args,
          message.id,
          card,
          payload,
          receipt.resultId,
          receipt.appliedAt,
        );
      }
      if (args.behavior === "deny") {
        this.store.patchMessage(args.threadId, message.id, { card: { ...card, answered: "deny", held: undefined } });
        return { claimed: true, state: "denied" };
      }
      revalidateOperation(payload.operation, this.routines, this.now());
      const resultId = this.apply(payload, message.id, fingerprint, args.botId);
      return this.settleApplied(args, message.id, card, payload, resultId);
    } catch (error) {
      const status = error instanceof RoutineRequestError ? error.status : 400;
      const detail = error instanceof Error ? error.message : String(error);
      this.store.patchMessage(args.threadId, message.id, {
        card: { ...card, held: detail.slice(0, 500) },
      });
      return {
        claimed: true,
        state: "invalid",
        error: detail,
        status,
      };
    }
  }

  private settleApplied(
    { botId, threadId, atOnce }: { botId: string; threadId: string; atOnce?: true },
    messageId: string,
    card: RoutineRequestOptionCard,
    payload: RoutineRequestCardData,
    resultId: string,
    appliedAt = this.now(),
  ): ResolveRoutineRequestResult {
    const applied: RoutineRequestCardData = {
      ...payload,
      appliedAt,
      resultId,
      ...(botId !== payload.botId && { elsewhere: true }),
      ...(atOnce && { atOnce }),
    };
    // The card was written at the ask; an interval counts from the Confirm.
    const next = payload.operation.action === "run_now" ? appliedAt : existingRoutine(this.routines, resultId)?.nextRunAt;
    const subtitle = next ? card.subtitle.replace(/^Next run: .*$/m, `Next run: ${formatInstant(next, this.timeZone())}`) : card.subtitle;
    const settled = this.store.patchMessage(threadId, messageId, {
      card: { ...card, subtitle, answered: "allow", held: undefined, routineRequest: applied },
    });
    if (!settled) throw new RoutineRequestError("This routine confirmation card is no longer available", 409);
    this.forgetSettledReceipt(payload, messageId);
    return { claimed: true, state: "applied", action: payload.operation.action, resultId };
  }

  private forgetSettledReceipt(payload: RoutineRequestCardData, messageId: string): void {
    this.forgetReceipt(requestCommit(payload, messageId));
  }

  private settleCommittedReceipt(
    args: { botId: string; threadId: string; requestId: string },
    messageId: string,
    card: RoutineRequestOptionCard,
  ): ResolveRoutineRequestResult | null {
    const receipt = this.routines.routineRequestReceipt(args.requestId);
    if (!receipt) return null;
    if (receipt.botId !== args.botId || receipt.threadId !== args.threadId || receipt.messageId !== messageId) {
      return {
        claimed: true,
        state: "invalid",
        error: "This committed routine request belongs to another conversation",
        status: 403,
      };
    }
    const settled = this.store.patchMessage(args.threadId, messageId, {
      card: { ...card, answered: "allow", held: undefined },
    });
    if (!settled) {
      return {
        claimed: true,
        state: "invalid",
        error: "This routine confirmation card is no longer available",
        status: 409,
      };
    }
    this.forgetReceipt(receipt);
    return {
      claimed: true,
      state: "applied",
      action: receipt.action,
      resultId: receipt.resultId,
    };
  }

  private forgetReceipt(request: RoutineRequestCommit): void {
    try {
      this.routines.forgetRoutineRequestReceipt(request);
    } catch {
      // The transcript is already durably settled. Retaining a redundant
      // receipt after a cleanup write failure is safe and a later duplicate
      // response will retry this cleanup.
    }
  }

  private apply(payload: RoutineRequestCardData, messageId: string, fingerprint: string, botId: string): string {
    const operation = payload.operation;
    const request = requestCommit(payload, messageId, fingerprint);
    switch (operation.action) {
      case "create":
        return this.routines.create(inputFromDefinition(operation.routine, botId), {
          ...request,
          action: "create",
          requestedBy: payload.requestedBy,
        }).id;
      case "update": {
        verifyManageSnapshot(operation, this.routines);
        const updated = this.routines.update(operation.routineId, updateFromChanges(operation.changes), {
          ...request,
          action: "update",
        });
        if (!updated) throw new RoutineRequestError("That routine no longer exists", 404);
        return updated.id;
      }
      case "pause":
      case "resume": {
        verifyManageSnapshot(operation, this.routines);
        const updated = this.routines.update(operation.routineId, { enabled: operation.action === "resume" }, {
          ...request,
          action: operation.action,
        });
        if (!updated) throw new RoutineRequestError("That routine no longer exists", 404);
        return updated.id;
      }
      case "run_now": {
        verifyManageSnapshot(operation, this.routines);
        const run = this.routines.runNow(operation.routineId, {
          ...request,
          action: "run_now",
        });
        if (!run) throw new RoutineRequestError("That routine no longer exists", 404);
        return run.id;
      }
      case "delete":
        verifyManageSnapshot(operation, this.routines);
        if (!this.routines.remove(operation.routineId, {
          ...request,
          action: "delete",
        })) {
          throw new RoutineRequestError("That routine no longer exists", 404);
        }
        return operation.routineId;
      default:
        throw new RoutineRequestError("Unsupported persisted routine action");
    }
  }
}
