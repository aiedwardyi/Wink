import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, extname, join, relative, resolve } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { isEffortLevel, type ModelSelection } from "./contracts.ts";
import { modelPickTime, sharedModelSelection, type PendingModelBot } from "./pending-model.ts";
import { currentModelEffort } from "../shared/model-effort.ts";
import { decodeCodexSelection, encodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { botAvatarChoiceSchema, botAvatarCropSchema, LATER_AVATAR_IDS, type BotAvatarCrop } from "../shared/bot-avatar.ts";
import { BOT_PROFILE_LIMITS } from "../shared/bot-profile.ts";
import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA, savedModel } from "../shared/replaced-models.ts";
import { CREATED_SECTION_LIMIT, isUnassignedSection } from "../shared/section-names.ts";

export const PROFILE_SYNC_FORMAT = "orbit.profile-sync" as const;
export const PROFILE_SYNC_VERSION = 1 as const;
export const PROFILE_SYNC_CHANGES_DIR = "changes";
export const PROFILE_SYNC_WORKSPACE_FILE = "workspace.json";
const PROFILE_SYNC_MAX_FILES = 100_000;
// a change log can hold PROFILE_SYNC_MAX_FILES, far past the open-file limit of a Mac or Linux process
const PROFILE_SYNC_OPEN_READS = 32;
const BASE_LOST_MS = 14 * 24 * 60 * 60_000;

const ID = z.string().trim().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const COLOR = z.enum([
  "green", "blue", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral", "white", "black", "gray",
]);
const modelPickIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
const portableBotChanges = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  title: z.string().trim().max(200).optional(),
  description: z.string().trim().max(BOT_PROFILE_LIMITS.description).optional(),
  color: COLOR.optional(),
  mascotExpression: z.string().trim().max(80).nullable().optional(),
  mascotStyle: botAvatarChoiceSchema.nullable().optional(),
  avatarAsset: z.string().trim().max(240).nullable().optional(),
  avatarCrop: botAvatarCropSchema.optional(),
  sectionId: ID.nullable().optional(),
  pinned: z.boolean().optional(),
  chiefOfStaff: z.boolean().optional(),
  instanceId: z.string().trim().max(160).nullable().optional(),
  model: z.string().trim().max(160).nullable().optional(),
  effort: z.string().trim().max(40).nullable().optional(),
  modelMode: z.enum(["automatic", "pinned"]).nullable().optional(),
  modelPickId: modelPickIdSchema.optional(),
  approvePeerComms: z.boolean().optional(),
  memoryNotes: z.boolean().nullable().optional(),
  memoryDocument: z.string().trim().max(240).nullable().optional(),
  projectNotes: z.string().trim().max(1_024).nullable().optional(),
  pinnedMessageId: ID.nullable().optional(),
  trashed: z.boolean().optional(),
  hidden: z.boolean().optional(),
}).strict();
const sectionChanges = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  order: z.number().int().min(0).max(10_000).optional(),
  createdAt: z.number().int().positive().optional(),
}).strict();
const createdSectionName = z.string().trim().min(1).max(60).refine((name) => !isUnassignedSection(name));
const createdSectionSchema = z.object({ name: createdSectionName, createdAt: z.number().int().positive() });
export const createdSectionNames = z.array(createdSectionName).min(1).max(CREATED_SECTION_LIMIT);
type CreatedSection = z.infer<typeof createdSectionSchema>;
const orderChanges = z.object({
  sectionOrder: z.array(ID).max(200).optional(),
  itemOrder: z.record(z.string().max(96), z.array(ID).max(500)).optional(),
}).strict();
// not strict: a later build adds a room field without a new extension
const roomChanges = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  createdAt: z.number().int().positive().optional(),
  threadId: ID.optional(),
  dm: z.boolean().optional(),
  duoLead: ID.optional(),
  bulletin: z.string().max(12_000).optional(),
  section: z.string().trim().max(60).nullable().optional(),
  pinned: z.boolean().optional(),
  pinnedMessageId: z.string().max(96).nullable().optional(),
  setupCompletedAt: z.number().int().nullable().optional(),
  setupSkippedAt: z.number().int().nullable().optional(),
  defaultResponder: z.union([
    z.object({ kind: z.literal("member"), botId: ID }),
    z.object({ kind: z.enum(["everyone", "mentions"]) }),
  ]).optional(),
}).catchall(z.json());

const SYNC_AVATAR_NAME = /^assets\/[A-Za-z0-9_-]{1,128}\.(png|jpg|jpeg|gif|webp)$/;
export const syncAvatarHash = (path: string) => /^assets\/([a-f0-9]{64})\.(?:png|jpg|jpeg|gif|webp)$/.exec(path)?.[1];
const photoChanges = z.union([
  z.object({ avatarAsset: z.string().regex(SYNC_AVATAR_NAME), avatarCleared: z.literal(false) }).strict(),
  z.object({ avatarAsset: z.null(), avatarCleared: z.literal(true) }).strict(),
]);

const operationSchema = z.object({
  format: z.literal(PROFILE_SYNC_FORMAT),
  version: z.literal(PROFILE_SYNC_VERSION),
  operationId: ID,
  deviceId: ID,
  sequence: z.number().int().positive().max(2_000_000_000),
  recordedAt: z.number().int().positive().max(9_999_999_999_999),
  baseCheckpoint: z.string().trim().max(160).optional(),
  entity: z.enum(["bot", "section", "order", "room", "photo"]),
  entityId: ID,
  changes: z.record(z.string().max(64), z.json()).optional(),
  deleted: z.boolean().optional(),
}).strict();

export type SyncEntity = z.infer<typeof operationSchema>["entity"];

export interface ProfileSyncOperation {
  format: typeof PROFILE_SYNC_FORMAT;
  version: typeof PROFILE_SYNC_VERSION;
  operationId: string;
  deviceId: string;
  sequence: number;
  recordedAt: number;
  baseCheckpoint?: string;
  entity: SyncEntity;
  entityId: string;
  changes?: Record<string, unknown>;
  deleted?: boolean;
}

interface SyncConflict {
  id: string;
  entity: SyncEntity;
  entityId: string;
  field: string;
  variants: Array<{ value: unknown; operationId: string; deviceId: string; recordedAt: number }>;
  chosenOperationId: string;
}

export interface SyncedBot {
  id: string;
  [key: string]: unknown;
}

interface SyncedSection {
  id: string;
  [key: string]: unknown;
}

export interface SyncedRoom {
  id: string;
  [key: string]: unknown;
}

interface SyncOrder {
  sectionOrder: string[];
  itemOrder: Record<string, string[]>;
}

interface FieldVersion {
  value: unknown;
  clearedPin?: string;
  operationId: string;
  deviceId: string;
  recordedAt: number;
  sequence: number;
}

export interface ProfileSyncState {
  bots: Record<string, SyncedBot>;
  modelRepairs?: Record<string, Record<string, unknown>>;
  botOrigins: Record<string, string>;
  botFallbacks: Record<string, string>;
  sections: Record<string, SyncedSection>;
  rooms: Record<string, SyncedRoom>;
  photo?: ProfileSyncOperation & { changes: z.infer<typeof photoChanges> };
  order: SyncOrder;
  tombstones: Record<string, ProfileSyncOperation>;
  conflicts: SyncConflict[];
  appliedOperationIds: string[];
  checkpoint: string;
  fieldVersions: Record<string, FieldVersion>;
}

export interface ProfileSyncSettings {
  workspaceId: string;
  deviceId: string;
  folder: string | null;
  botMap: Record<string, string>;
  /** Global ids of bots the user deleted here; only these publish a delete. */
  pendingBotDeletes: string[];
  sectionMap: Record<string, string>;
  reviewedResolutions: Record<string, Record<string, string>>;
  nextSequence: number;
  seenCheckpoint: string;
  syncChats: boolean;
  /** `entity:id:field` -> hash of the value this device and the folder last agreed on. */
  syncedHashes: Record<string, string>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().flatMap((key) => {
    const child = (value as Record<string, unknown>)[key];
    return child === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(child)}`];
  }).join(",")}}`;
}

export function localIdForSyncId(map: Record<string, string>, syncId: string): string | undefined {
  return Object.entries(map).find(([, mappedId]) => mappedId === syncId)?.[0];
}

export function bindSyncId(map: Record<string, string>, localId: string, syncId: string): void {
  for (const [mappedLocalId, mappedSyncId] of Object.entries(map)) {
    if (mappedLocalId !== localId && mappedSyncId === syncId) delete map[mappedLocalId];
  }
  map[localId] = syncId;
}

const workspaceSchema = z.object({
  format: z.literal(PROFILE_SYNC_FORMAT),
  version: z.literal(PROFILE_SYNC_VERSION),
  workspaceId: ID,
}).strict();

const settingsSchema = z.object({
  workspaceId: ID,
  deviceId: ID,
  folder: z.string().trim().max(1_000).nullable(),
  botMap: z.record(ID, ID).default({}),
  pendingBotDeletes: z.array(ID).default([]),
  sectionMap: z.record(z.string().trim().min(1).max(100), ID).default({}),
  reviewedResolutions: z.record(z.string().trim().min(1).max(512), z.record(z.string().trim().min(1).max(240), ID)).default({}),
  nextSequence: z.number().int().positive().max(2_000_000_000).default(1),
  seenCheckpoint: z.string().trim().max(160).default(""),
  syncChats: z.boolean().default(false),
  syncedHashes: z.record(z.string().max(240), z.string().max(64)).default({}),
}).strict();

function versionStamp(version: Pick<FieldVersion, "recordedAt" | "deviceId" | "sequence" | "operationId">): string {
  const picked = modelPickTime(version.operationId.split(".pick-")[1]);
  const tie = picked === undefined ? "" : `${String(picked).padStart(14, "0")}:`;
  return `${String(version.recordedAt).padStart(14, "0")}:${tie}${version.deviceId}:${String(version.sequence).padStart(12, "0")}:${version.operationId}`;
}

export function stamp(operation: ProfileSyncOperation): string {
  return versionStamp(operation);
}

function fieldKey(operation: ProfileSyncOperation, field: string): string {
  return `${operation.entity}:${operation.entityId}:${field}`;
}

function entityKey(operation: ProfileSyncOperation): string {
  return `${operation.entity}:${operation.entityId}`;
}

function valueEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

const CHANGE_SCHEMAS = { bot: portableBotChanges, section: sectionChanges, order: orderChanges, room: roomChanges, photo: photoChanges };

function validateChanges(operation: ProfileSyncOperation): Record<string, unknown> | undefined {
  if (!operation.changes) return undefined;
  const createdAt = operation.entity === "section" && operation.changes.createdAt === undefined
    ? /\.section-created-(\d+)$/.exec(operation.operationId)?.[1]
    : undefined;
  const changes = createdAt === undefined ? operation.changes : { ...operation.changes, createdAt: Number(createdAt) };
  const modelPickId = operation.entity === "bot" ? /\.pick-([0-9a-f]{32})$/.exec(operation.operationId)?.[1] : undefined;
  const parsed = CHANGE_SCHEMAS[operation.entity].safeParse(modelPickId ? { ...changes, modelPickId } : changes);
  if (!parsed.success) throw new Error(`Invalid ${operation.entity} sync changes`);
  return parsed.data as Record<string, unknown>;
}

function parseSyncOperation(value: unknown): ProfileSyncOperation {
  const parsed = operationSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid profile sync operation");
  const operation = parsed.data as ProfileSyncOperation;
  if (operation.entity === "photo" && (operation.deleted || operation.entityId !== "profile")) throw new Error("Invalid photo operation");
  if (!operation.deleted && !operation.changes) throw new Error("Sync operation has no changes");
  validateChanges(operation);
  return operation;
}

export function createSyncOperation(input: Omit<ProfileSyncOperation, "format" | "version">): ProfileSyncOperation {
  // Like section timestamps, pick IDs travel outside the fields older readers validate.
  if (input.entity === "bot" && input.changes?.modelPickId !== undefined) {
    const { modelPickId, ...changes } = portableBotChanges.parse(input.changes);
    input = { ...input, operationId: `${input.operationId}.pick-${modelPickId}`, changes };
  }
  if (input.entity === "section" && input.changes?.createdAt !== undefined) {
    const { createdAt, ...changes } = sectionChanges.parse(input.changes);
    // Older readers reject new section fields but treat operation IDs as opaque.
    input = { ...input, operationId: `${input.operationId}.section-created-${createdAt}`, changes };
  }
  return parseSyncOperation({ format: PROFILE_SYNC_FORMAT, version: PROFILE_SYNC_VERSION, ...input });
}

export function emptyProfileSyncState(): ProfileSyncState {
  return {
    bots: {},
    botOrigins: {},
    botFallbacks: {},
    sections: {},
    rooms: {},
    order: { sectionOrder: [], itemOrder: {} },
    tombstones: {},
    conflicts: [],
    appliedOperationIds: [],
    checkpoint: "",
    fieldVersions: {},
  };
}

function operationSawPrior(
  operation: ProfileSyncOperation,
  previous: Pick<FieldVersion, "operationId">,
  appliedOrder: Map<string, number>,
): boolean {
  const base = operation.baseCheckpoint;
  if (!base) return false;
  const baseIndex = appliedOrder.get(base);
  const previousIndex = appliedOrder.get(previous.operationId);
  if (baseIndex === undefined || previousIndex === undefined) return false;
  return previousIndex <= baseIndex;
}

function setField(
  state: ProfileSyncState,
  operation: ProfileSyncOperation,
  field: string,
  value: unknown,
  appliedOrder: Map<string, number>,
): void {
  const key = fieldKey(operation, field);
  const previous = state.fieldVersions[key];
  const sawPrior = previous ? operationSawPrior(operation, previous, appliedOrder) : false;
  if (field !== "modelPickId" && previous && !valueEqual(previous.value, value) && previous.deviceId !== operation.deviceId && !sawPrior) {
    const conflictId = `${key}:${previous.operationId}:${operation.operationId}`;
    if (!state.conflicts.some((conflict) => conflict.id === conflictId || conflict.id === `${key}:${operation.operationId}:${previous.operationId}`)) {
      const versions = [previous, { value, operationId: operation.operationId, deviceId: operation.deviceId, recordedAt: operation.recordedAt, sequence: operation.sequence }];
      versions.sort((left, right) => versionStamp(left).localeCompare(versionStamp(right)));
      const chosen = versions.at(-1)!;
      state.conflicts.push({
        id: conflictId,
        entity: operation.entity,
        entityId: operation.entityId,
        field,
        variants: versions.map(({ value: variantValue, operationId, deviceId, recordedAt }) => ({ value: clone(variantValue), operationId, deviceId, recordedAt })),
        chosenOperationId: chosen.operationId,
      });
    }
  }
  if (sawPrior) {
    state.conflicts = state.conflicts.filter((conflict) =>
      !(conflict.entity === operation.entity && conflict.entityId === operation.entityId && conflict.field === field),
    );
  }
  const current = state.fieldVersions[key];
  const nextVersion: FieldVersion = {
    value: clone(value),
    operationId: operation.operationId,
    deviceId: operation.deviceId,
    recordedAt: operation.recordedAt,
    sequence: operation.sequence,
  };
  if (!current || stamp(operation) >= versionStamp(current)) {
    if (operation.entity === "room" && field === "pinnedMessageId" && value === null) {
      const prior = typeof current?.value === "string" ? current.value : current?.clearedPin;
      if (prior) nextVersion.clearedPin = prior;
    }
    state.fieldVersions[key] = nextVersion;
    if (operation.entity === "order") {
      if (field === "sectionOrder") state.order.sectionOrder = [...(value as string[])];
      else if (field === "itemOrder") state.order.itemOrder = clone(value as Record<string, string[]>);
    } else if (operation.entity !== "photo") {
      const records = { bot: state.bots, section: state.sections, room: state.rooms }[operation.entity];
      const target = records[operation.entityId] ?? { id: operation.entityId };
      target[field] = clone(value);
      records[operation.entityId] = target;
    }
  }
}

export function applySyncOperations(
  initial: ProfileSyncState,
  operations: Iterable<ProfileSyncOperation>,
  now?: number,
): ProfileSyncState {
  const state = clone(initial);
  const sorted = [...operations].map(parseSyncOperation).sort((left, right) => stamp(left).localeCompare(stamp(right)));
  const appliedOperationIds = new Set(state.appliedOperationIds);
  const appliedOrder = new Map(state.appliedOperationIds.map((id, index) => [id, index]));
  const markApplied = (operationId: string) => {
    appliedOperationIds.add(operationId);
    if (!appliedOrder.has(operationId)) appliedOrder.set(operationId, appliedOrder.size);
  };
  const fullWrites = new Map<string, ProfileSyncOperation[]>();
  const parents = new Map<string, string>();
  const picks = new Map<string, { operationId: string; deviceId: string; values: Record<string, unknown> }[]>();
  for (const operation of sorted) {
    if (appliedOperationIds.has(operation.operationId)) continue;
    if (operation.baseCheckpoint && appliedOrder.has(operation.baseCheckpoint)) parents.set(operation.operationId, operation.baseCheckpoint);
    if (operation.entity === "photo") {
      if (!state.photo || stamp(operation) > stamp(state.photo)) {
        state.photo = { ...operation, changes: photoChanges.parse(operation.changes) };
      }
      markApplied(operation.operationId);
      continue;
    }
    const tombstone = state.tombstones[entityKey(operation)];
    if (operation.deleted) {
      if (!tombstone || stamp(operation) > stamp(tombstone)) {
        state.tombstones[entityKey(operation)] = clone(operation);
        if (operation.entity === "bot") delete state.bots[operation.entityId];
        if (operation.entity === "section") delete state.sections[operation.entityId];
        if (operation.entity === "room") delete state.rooms[operation.entityId];
      }
      markApplied(operation.operationId);
      continue;
    }
    if (tombstone) {
      markApplied(operation.operationId);
      continue;
    }
    const changes = validateChanges(operation) ?? {};
    if (operation.entity === "bot" && MODEL_CHOICE.some((field) => field in changes)) {
      const { entityId, deviceId, operationId } = operation;
      const history = picks.get(entityId) ?? [];
      const current = state.bots[entityId];
      let repaired = false;
      if (state.modelRepairs) delete state.modelRepairs[entityId];
      // 1.0.357 sends only the changed parts. Fill the rest from the choice that PC saw.
      if (typeof changes.modelPickId === "string" && MODEL_CHOICE.some((field) => !(field in changes))) {
        const seen = new Set<string>();
        for (let at = operation.baseCheckpoint; at; at = parents.get(at)) seen.add(at);
        const base = history.findLast((pick) => pick.deviceId === deviceId || seen.has(pick.operationId))?.values;
        if (base?.instanceId && base.model) {
          for (const field of MODEL_CHOICE) {
            if (field in changes) continue;
            changes[field] = base[field] ?? null;
            if (!valueEqual(changes[field], current?.[field] ?? null)) repaired = true;
          }
        }
      }
      const values = Object.fromEntries(MODEL_CHOICE.map((field) => [field, field in changes ? changes[field] : current?.[field]]));
      if (repaired) (state.modelRepairs ??= {})[entityId] = values;
      history.push({ operationId, deviceId, values });
      picks.set(entityId, history);
    }
    if (operation.entity === "bot" && !Object.hasOwn(state.botOrigins, operation.entityId) &&
        ["name", "title", "description", "color"].every((key) => Object.hasOwn(changes, key))) {
      fullWrites.set(operation.entityId, [...(fullWrites.get(operation.entityId) ?? []), operation]);
    }
    for (const [field, value] of Object.entries(changes)) {
      // a bot with no picked style publishes null; it must not erase an icon another device picked
      if (field === "mascotStyle" && value === null) continue;
      setField(state, operation, field, value, appliedOrder);
    }
    markApplied(operation.operationId);
  }
  // A bot's publisher is its first full write that saw no other; a skewed clock or a peer's edit can sort first.
  // A base still missing after BASE_LOST_MS only names a fallback, so a publisher delivered later still wins on every PC.
  for (const [botId, writes] of fullWrites) {
    const origin = (lost: boolean) => writes.find((write) => (!write.baseCheckpoint || appliedOrder.has(write.baseCheckpoint) ||
      (lost && now !== undefined && now - write.recordedAt >= BASE_LOST_MS)) &&
      !writes.some((other) => other !== write && operationSawPrior(write, other, appliedOrder)));
    const known = origin(false);
    const fallback = known ? undefined : origin(true);
    if (known) state.botOrigins[botId] = known.deviceId;
    else if (fallback) state.botFallbacks[botId] = fallback.deviceId;
  }
  state.appliedOperationIds = [...appliedOperationIds].slice(-10_000);
  state.checkpoint = state.appliedOperationIds.at(-1) ?? state.checkpoint;
  return state;
}

export function serializeSyncOperation(operation: ProfileSyncOperation): string {
  return `${JSON.stringify(parseSyncOperation(operation))}\n`;
}

export function parseSyncOperationText(text: string): ProfileSyncOperation {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SyntaxError("Profile sync file is not valid JSON");
  }
  return parseSyncOperation(value);
}

// Bot fields older builds reject travel in their own op, under an extension those builds never read.
const OWN_OP_EXTENSIONS = { memoryNotes: "notes", projectNotes: "paths", pinnedMessageId: "pin", mascotStyle: "style", trashed: "trash", hidden: "archive" } as const;

const laterAvatarEnding = (style: unknown) => Object.entries(LATER_AVATAR_IDS).find(([, ids]) => ids.some((id) => id === style))?.[0];

function ownOpFields(changes: Record<string, unknown>): Array<[field: string, extension: string]> {
  return Object.entries(OWN_OP_EXTENSIONS).flatMap(([field, extension]) => {
    const own = !(field in changes) ? undefined : field === "mascotStyle" ? laterAvatarEnding(changes[field]) : extension;
    return own ? [[field, own]] : [];
  });
}

export function syncOperationFileName(operation: ProfileSyncOperation): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "_");
  // Keep the extension lists in Drive mirror and Google sync aligned with this reader.
  const own = operation.entity === "bot" ? ownOpFields(operation.changes ?? {})[0] : undefined;
  const ext = operation.entity === "room" || operation.entity === "photo" ? operation.entity : own?.[1] ?? "json";
  return `${String(operation.sequence).padStart(12, "0")}-${safe(operation.deviceId)}-${safe(operation.operationId)}.${ext}`;
}

const isSyncOperationFile = (name: string) => /\.(?:json|notes|paths|pin|style|look|trash|archive|room|photo)$/.test(name);

export function writeSyncOperation(folder: string, operation: ProfileSyncOperation): string {
  const parsed = parseSyncOperation(operation);
  const directory = join(folder, PROFILE_SYNC_CHANGES_DIR);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, syncOperationFileName(parsed));
  writeFileAtomic(path, serializeSyncOperation(parsed));
  statusReads.delete(folder);
  return path;
}

interface SyncLog {
  operations: ProfileSyncOperation[];
  invalidFiles: string[];
  truncated: boolean;
  incomplete?: true;
}

function unavailableLog(error: unknown): SyncLog {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return { operations: [], invalidFiles: [], truncated: false };
  return { operations: [], invalidFiles: [PROFILE_SYNC_CHANGES_DIR], truncated: false, incomplete: true };
}

// A complete record from another version may use an unknown schema. A failed read can hide a previously applied edit.
const incompleteRead = (error: unknown) => error instanceof SyntaxError || (error instanceof Error && "code" in error);

export function readSyncOperations(folder: string): SyncLog {
  const directory = join(folder, PROFILE_SYNC_CHANGES_DIR);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    return unavailableLog(error);
  }
  const operations: ProfileSyncOperation[] = [];
  const invalidFiles: string[] = [];
  const jsonNames = names.filter(isSyncOperationFile).sort();
  const truncated = jsonNames.length > PROFILE_SYNC_MAX_FILES;
  let incomplete = truncated;
  for (const name of jsonNames.slice(0, PROFILE_SYNC_MAX_FILES)) {
    const path = join(directory, basename(name));
    try {
      operations.push(parseSyncOperationText(readFileSync(path, "utf8")));
    } catch (error) {
      incomplete ||= incompleteRead(error);
      invalidFiles.push(name);
    }
  }
  if (truncated) invalidFiles.push("[profile sync change log exceeds the supported file limit]");
  return { operations, invalidFiles, truncated, ...(incomplete && { incomplete: true }) };
}

/** readSyncOperations off the event loop, for the poll that runs while the first page loads. */
export async function readSyncOperationsAsync(folder: string): Promise<ReturnType<typeof readSyncOperations>> {
  const directory = join(folder, PROFILE_SYNC_CHANGES_DIR);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    return unavailableLog(error);
  }
  const jsonNames = names.filter(isSyncOperationFile).sort();
  const truncated = jsonNames.length > PROFILE_SYNC_MAX_FILES;
  let incomplete = truncated;
  const files = jsonNames.slice(0, PROFILE_SYNC_MAX_FILES);
  const read: Array<{ name: string; operation: ProfileSyncOperation | null }> = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PROFILE_SYNC_OPEN_READS, files.length) }, async () => {
    while (next < files.length) {
      const index = next++;
      const name = files[index]!;
      try {
        read[index] = { name, operation: parseSyncOperationText(await readFile(join(directory, basename(name)), "utf8")) };
      } catch (error) {
        incomplete ||= incompleteRead(error);
        read[index] = { name, operation: null };
      }
    }
  }));
  const operations = read.flatMap((item) => item.operation ? [item.operation] : []);
  const invalidFiles = read.flatMap((item) => item.operation ? [] : [item.name]);
  if (truncated) invalidFiles.push("[profile sync change log exceeds the supported file limit]");
  return { operations, invalidFiles, truncated, ...(incomplete && { incomplete: true }) };
}

/** Only a complete log for the same folder and workspace can advance the local baseline. */
export async function readSyncOperationsFor(folder: string, target: () => string, blocked?: (files: string[]) => void): Promise<SyncLog | null> {
  const before = target();
  const read = await readSyncOperationsAsync(folder);
  if (target() !== before) return null;
  if (!read.incomplete) return read;
  blocked?.(read.invalidFiles);
  return null;
}

export function loadOrCreateSyncWorkspace(folder: string, fallbackWorkspaceId: string): string {
  const path = join(folder, PROFILE_SYNC_WORKSPACE_FILE);
  try {
    return workspaceSchema.parse(JSON.parse(readFileSync(path, "utf8"))).workspaceId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const workspaceId = ID.parse(fallbackWorkspaceId);
  writeFileAtomic(path, `${JSON.stringify({ format: PROFILE_SYNC_FORMAT, version: PROFILE_SYNC_VERSION, workspaceId }, null, 2)}\n`);
  return workspaceId;
}

export function loadProfileSyncSettings(dataDir: string): ProfileSyncSettings {
  const path = join(dataDir, "profile-sync.json");
  try {
    const parsed = settingsSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data;
  } catch {}
  return {
    workspaceId: randomUUID(),
    deviceId: randomUUID(),
    folder: null,
    botMap: {},
    pendingBotDeletes: [],
    sectionMap: {},
    reviewedResolutions: {},
    nextSequence: 1,
    seenCheckpoint: "",
    syncChats: false,
    syncedHashes: {},
  };
}

export function saveProfileSyncSettings(dataDir: string, settings: ProfileSyncSettings): ProfileSyncSettings {
  const parsed = settingsSchema.parse(settings);
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(join(dataDir, "profile-sync.json"), `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}

export function loadCreatedSections(dataDir: string): CreatedSection[] {
  try {
    return createdSectionSchema.array().max(CREATED_SECTION_LIMIT).parse(JSON.parse(readFileSync(join(dataDir, "created-sections.json"), "utf8")));
  } catch {
    return [];
  }
}

export function saveCreatedSections(dataDir: string, sections: CreatedSection[]): void {
  writeFileAtomic(join(dataDir, "created-sections.json"), `${JSON.stringify(sections)}\n`);
}

export function mergeCreatedSections(local: CreatedSection[], remote: Iterable<unknown>): CreatedSection[] {
  const newest = new Map(local.map((section) => [section.name, section]));
  for (const section of remote) {
    const parsed = createdSectionSchema.safeParse(section);
    if (!parsed.success) continue;
    const { name, createdAt } = parsed.data;
    if (createdAt > (newest.get(name)?.createdAt ?? 0)) newest.set(name, parsed.data);
  }
  return [...newest.values()]
    .sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name, "en"))
    .slice(0, CREATED_SECTION_LIMIT);
}

export function validateSyncFolder(folder: string): string {
  const candidate = folder.trim();
  if (!candidate) throw new Error("Choose a Google Drive folder first");
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) throw new Error("The selected sync folder is unavailable");
  return realpathSync(candidate);
}

export const PROFILE_SYNC_ASSETS_DIR = "assets";
const PROFILE_SYNC_MAX_AVATAR_BYTES = 10 * 1024 * 1024;

const SYNC_AVATAR_EXTS = ["png", "jpg", "gif", "webp"] as const;

interface SyncBotMatchCandidate {
  id: string;
  name: string;
  section?: string | null;
  hidden?: boolean;
}

function normalizeSyncAvatarExt(ext: string): string | null {
  const lower = ext.toLowerCase();
  const normalized = lower === "jpeg" ? "jpg" : lower;
  return (SYNC_AVATAR_EXTS as readonly string[]).includes(normalized) ? normalized : null;
}

// Custom avatars are attachment files; copy the bytes into the sync folder
// under a content hash so both devices converge on one filename per image.
const avatarName = (bytes: Buffer, ext: string) => `${PROFILE_SYNC_ASSETS_DIR}/${createHash("sha256").update(bytes).digest("hex")}.${ext}`;

export function writeSyncAvatarAsset(
  folder: string,
  bytes: Buffer,
  ext: string,
  maxBytes = PROFILE_SYNC_MAX_AVATAR_BYTES,
): string {
  const normalized = normalizeSyncAvatarExt(ext);
  if (!normalized) throw new Error("Unsupported sync avatar type");
  if (bytes.byteLength === 0) throw new Error("Empty sync avatar");
  if (bytes.byteLength > maxBytes) throw new Error("Sync avatar exceeds the size limit");
  const name = avatarName(bytes, normalized);
  mkdirSync(join(folder, PROFILE_SYNC_ASSETS_DIR), { recursive: true });
  const path = join(folder, PROFILE_SYNC_ASSETS_DIR, basename(name));
  if (!readSyncAvatarAsset(folder, name, maxBytes)) writeFileAtomic(path, bytes, { mode: 0o600 });
  return name;
}

export function resolveSyncAvatarPath(
  folder: string,
  avatarAsset: unknown,
  maxBytes = PROFILE_SYNC_MAX_AVATAR_BYTES,
): string | null {
  if (typeof avatarAsset !== "string" || !SYNC_AVATAR_NAME.test(avatarAsset)) return null;
  const base = resolve(folder);
  const target = resolve(base, avatarAsset);
  const rel = relative(base, target);
  if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return null;
  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > maxBytes) return null;
  } catch {
    return null;
  }
  return target;
}

export function readSyncAvatarAsset(
  folder: string,
  avatarAsset: unknown,
  maxBytes = PROFILE_SYNC_MAX_AVATAR_BYTES,
): { bytes: Buffer; ext: string } | null {
  const path = resolveSyncAvatarPath(folder, avatarAsset, maxBytes);
  if (!path) return null;
  try {
    const bytes = readFileSync(path);
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
    const hash = syncAvatarHash(String(avatarAsset));
    if (hash && createHash("sha256").update(bytes).digest("hex") !== hash) return null;
    const ext = normalizeSyncAvatarExt(path.split(".").pop() ?? "");
    if (!ext) return null;
    return { bytes, ext };
  } catch {
    return null;
  }
}

// Ops saved before avatarCrop synced carry none; a photo import then needs a photo crop.
export function importedSyncAvatarCrop(synced: unknown, current: BotAvatarCrop | undefined): BotAvatarCrop {
  const parsed = botAvatarCropSchema.safeParse(synced);
  if (parsed.success) return parsed.data;
  return current && current !== "mascot" ? current : "circle";
}

export function syncAvatarMatches(folder: string, avatarAsset: unknown, bytes: Buffer): boolean {
  return readSyncAvatarAsset(folder, avatarAsset)?.bytes.equals(bytes) ?? false;
}

/** The asset this PC last synced for a bot's picture, found by the hash it kept; null when the folder no longer holds it. */
function lastSyncedAvatarAsset(folder: string, base: string): string | null {
  let names: string[];
  try {
    names = readdirSync(join(folder, PROFILE_SYNC_ASSETS_DIR));
  } catch {
    return null;
  }
  const asset = names.map((name) => `${PROFILE_SYNC_ASSETS_DIR}/${name}`).find((candidate) => syncValueHash(candidate) === base);
  return asset && resolveSyncAvatarPath(folder, asset) ? asset : null;
}

/** Restore a missing attachment or the exact prefix left by an interrupted restore on an older PC. */
export function restoreSyncedAvatar(folder: string, synced: Record<string, string>, entityId: string,
  attachmentsDir: string, name: string, whole?: (bytes: Buffer) => boolean): boolean | "unavailable" | "fragment" {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return false;
  const base = synced[syncedKey("bot", entityId, "avatarAsset")];
  if (!base || base === syncValueHash(null)) return false;
  const path = join(attachmentsDir, name);
  let missing = false;
  try {
    const current = statSync(path, { throwIfNoEntry: false });
    missing = !current;
    if (current && current.size > PROFILE_SYNC_MAX_AVATAR_BYTES) return false;
    const bytes = current && readFileSync(path);
    if (bytes && syncValueHash(avatarName(bytes, extname(name).slice(1))) === base) return false;
    const asset = readSyncAvatarAsset(folder, lastSyncedAvatarAsset(folder, base));
    if (!asset) {
      if (!bytes) return false;
      if (!whole) return "unavailable";
      return whole(bytes) ? false : "fragment";
    }
    if (extname(name) !== `.${asset.ext}`) return false;
    if (bytes && (bytes.length >= asset.bytes.length || !asset.bytes.subarray(0, bytes.length).equals(bytes))) return false;
    mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path, asset.bytes, { mode: 0o600, exclusive: missing });
    return true;
  } catch {
    return missing ? false : "unavailable";
  }
}

const namesSignature = (names: string[]) => createHash("sha256").update(names.filter(isSyncOperationFile).sort().join("\n")).digest("hex");

// Change files are never rewritten in place, so their names alone say whether the log moved.
export function syncOperationsSignature(folder: string): string {
  let names: string[];
  try {
    names = readdirSync(join(folder, PROFILE_SYNC_CHANGES_DIR));
  } catch {
    return "";
  }
  return namesSignature(names);
}

type SyncStatus = { operations: number; invalidFiles: string[] };
const statusReads = new Map<string, { key: string; read: Promise<SyncStatus> }>();

// Off the event loop and shared while in flight: the first page asks for it while a change log of thousands of files is cold.
// Keeps only clean reads: import rereads while any file is invalid, so status does too.
export async function syncOperationsStatus(folder: string): Promise<SyncStatus> {
  const directory = join(folder, PROFILE_SYNC_CHANGES_DIR);
  const [names, changed] = await Promise.all([readdir(directory).catch(() => null), stat(directory).catch(() => null)]);
  const key = `${names ? namesSignature(names) : ""}${changed ? `\n${changed.mtimeMs}` : ""}`;
  const kept = statusReads.get(folder);
  if (kept?.key === key) return kept.read;
  const read = readSyncOperationsAsync(folder).then((found) => {
    if (found.invalidFiles.length && statusReads.get(folder)?.read === read) statusReads.delete(folder);
    return { operations: found.operations.length, invalidFiles: found.invalidFiles };
  });
  statusReads.set(folder, { key, read });
  return read;
}

export interface SyncEntityValues {
  entity: SyncEntity;
  entityId: string;
  changes: Record<string, unknown>;
}

const syncedKey = (entity: SyncEntity, entityId: string, field: string) => `${entity}:${entityId}:${field}`;

/** `entity:id:field` -> the stamp of its newest change in this read of the folder. */
export function fieldStamps(state: ProfileSyncState): Record<string, number> {
  return Object.fromEntries(Object.entries(state.fieldVersions).map(([key, version]) => [key, version.recordedAt]));
}

const neededStamp = (stamps: Record<string, number>, keys: readonly string[], now: number) => Math.max(now, ...keys.map((key) => (stamps[key] ?? 0) + 1));

/** The later of now and 1 ms after the newest stamp this PC knows for these fields, kept as their newest. */
export function editStamp(stamps: Record<string, number>, entity: SyncEntity, entityId: string, fields: readonly string[], now: number, pickId?: unknown): number {
  const keys = fields.map((field) => syncedKey(entity, entityId, field));
  const at = neededStamp(stamps, keys, modelPickTime(pickId) ?? now);
  for (const key of keys) stamps[key] = at;
  return at;
}

// one choice each: half of it from one PC never joins the other half from another
const MODEL_CHOICE = ["instanceId", "model", "effort", "modelMode", "modelPickId"];
const ONE_CHOICE = [MODEL_CHOICE, ["avatarAsset", "avatarCrop"]];

/** An edit as one change for each stamp its fields need, so a field a fast clock touched takes no other along. `syncFields` names a field as the folder does. */
export function changesByStamp(stamps: Record<string, number>, item: SyncEntityValues, now: number, syncFields = (field: string) => [field]): SyncEntityValues[] {
  const byStamp = new Map<number, SyncEntityValues["changes"]>();
  for (const [field, value] of Object.entries(item.changes)) {
    const fields = ONE_CHOICE.find((choice) => choice.includes(field))?.filter((each) => each in item.changes) ?? syncFields(field);
    const picked = MODEL_CHOICE.includes(field) ? modelPickTime(item.changes.modelPickId) : undefined;
    const at = neededStamp(stamps, fields.map((each) => syncedKey(item.entity, item.entityId, each)), picked ?? now);
    byStamp.set(at, { ...byStamp.get(at), [field]: value });
  }
  return [...byStamp.values()].map((changes) => ({ ...item, changes }));
}

export function syncValueHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value ?? null)).digest("hex").slice(0, 32);
}

// A restored picture synced before crops already has the default photo crop.
function originalPhotoCrop(synced: Record<string, string>, id: string, local: Record<string, unknown>): boolean {
  return local.avatarCrop === "circle" && typeof local.avatarAsset === "string" &&
    synced[syncedKey("bot", id, "avatarCrop")] === undefined && synced[syncedKey("bot", id, "avatarAsset")] === syncValueHash(local.avatarAsset);
}

/** Only fields that moved since the last sync; unchanged entities drop out. */
export function unsyncedChanges(synced: Record<string, string>, local: readonly SyncEntityValues[]): SyncEntityValues[] {
  return local.flatMap((item) => {
    const changes = Object.fromEntries(Object.entries(item.changes).filter(([field, value]) =>
      synced[syncedKey(item.entity, item.entityId, field)] !== syncValueHash(value)));
    if (item.entity === "bot") {
      if ("avatarCrop" in changes && originalPhotoCrop(synced, item.entityId, item.changes)) delete changes.avatarCrop;
      for (const fields of ONE_CHOICE) {
        if (!fields.some((field) => field in changes)) continue;
        if (fields === MODEL_CHOICE && !("instanceId" in item.changes || "modelPickId" in item.changes)) continue;
        for (const field of fields) if (field in item.changes) changes[field] = item.changes[field];
      }
    }
    return Object.keys(changes).length ? [{ ...item, changes }] : [];
  });
}

// 1.0.60 rejects a bot op carrying any of these keys, 1.0.184 one carrying memoryNotes, 1.0.185 projectNotes, 1.0.200 pinnedMessageId, 1.0.288 hidden
const LATER_BOT_DEFAULTS: Record<string, unknown> = { effort: null, modelMode: null, approvePeerComms: false, memoryNotes: null, projectNotes: null, pinnedMessageId: null, hidden: false };

/** Leaves never-synced defaults of LATER_BOT_DEFAULTS out of the op, marking them synced so a later change still publishes. */
export function compatibleSyncChanges(synced: Record<string, string>, item: SyncEntityValues): SyncEntityValues {
  if (item.entity !== "bot") return item;
  const changes = { ...item.changes };
  for (const [field, fallback] of Object.entries(LATER_BOT_DEFAULTS)) {
    if ("modelPickId" in changes && MODEL_CHOICE.includes(field)) continue;
    const key = syncedKey("bot", item.entityId, field);
    if (!(field in changes) || synced[key] !== undefined || !valueEqual(changes[field], fallback)) continue;
    synced[key] = syncValueHash(fallback);
    delete changes[field];
  }
  return { ...item, changes };
}

/** Fields older builds reject travel separately so those builds can still read the rest. */
export function ownOpSyncChanges(item: SyncEntityValues): SyncEntityValues[] {
  const own = item.entity === "bot" ? ownOpFields(item.changes).map(([field]) => field) : [];
  const rest = Object.fromEntries(Object.entries(item.changes).filter(([field]) => !own.includes(field)));
  return [rest, ...own.map((field) => ({ [field]: item.changes[field] }))]
    .filter((changes) => Object.keys(changes).length)
    .map((changes) => ({ ...item, changes }));
}

const refusedWarned = new Set<string>();
// the fields applySyncOperations needs in one op to count it as a bot's creation
const FULL_WRITE_FIELDS = ["name", "title", "description", "color"];

/** Whether this PC and the folder ever agreed on the bot; a creation goes out in one change. */
export const botPublished = (synced: Record<string, string>, botId: string) => FULL_WRITE_FIELDS.some((field) => synced[syncedKey("bot", botId, field)] !== undefined);

/** Fields the sync schema refuses stay on this PC, warned once per value, so the other fields still publish. A bot never published waits whole, so its creation never goes out without them. */
export function publishableSyncChanges(synced: Record<string, string>, item: SyncEntityValues): SyncEntityValues {
  const parsed = CHANGE_SCHEMAS[item.entity].safeParse(item.changes);
  if (parsed.success) return item;
  const refused = new Set(parsed.error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys" ? issue.keys : issue.path.slice(0, 1).map(String)));
  for (const field of refused) {
    const key = `${syncedKey(item.entity, item.entityId, field)}:${syncValueHash(item.changes[field])}`;
    if (refusedWarned.has(key)) continue;
    refusedWarned.add(key);
    console.warn(`bot sync: kept ${item.entity} ${item.entityId} ${field} on this PC, sync refuses its value`);
  }
  if (item.entity === "bot" && !botPublished(synced, item.entityId) && FULL_WRITE_FIELDS.some((field) => refused.has(field))) return { ...item, changes: {} };
  if (item.entity === "bot") {
    for (const fields of ONE_CHOICE) if (fields.some((field) => refused.has(field))) for (const field of fields) refused.add(field);
  }
  return { ...item, changes: Object.fromEntries(Object.entries(item.changes).filter(([field]) => !refused.has(field))) };
}

/** The shared Astra ID is understood by older peers and resolves through the replacement table on newer ones. */
export function portableSyncModel(kind: string | undefined, model: string): string {
  if (kind !== "codex") return model;
  const decoded = decodeCodexSelection(model);
  return decoded.modelProvider === OFFICIAL_CODEX_PROVIDER && decoded.model === CODEX_ASTRA.id
    ? PREVIOUS_CODEX_ASTRA.id : model;
}

export function syncedModelFields(bot: PendingModelBot, driverKind: (id: string) => string | undefined) {
  const selection = sharedModelSelection(bot);
  const kind = driverKind(selection.instanceId);
  return {
    ...(bot.modelPickId && { modelPickId: bot.modelPickId }),
    instanceId: selection.instanceId,
    model: portableSyncModel(kind, selection.model),
    effort: currentModelEffort(kind, selection.effort) ?? null,
    modelMode: selection.mode ?? null,
  };
}

export function syncedModelPatch(bot: PendingModelBot, apply: SyncEntityValues["changes"],
  offers: (id: string, model: string) => boolean, driverKind: (id: string) => string | undefined): Partial<PendingModelBot> {
  if (!MODEL_CHOICE.some(field => field in apply)) return {};
  const shared = sharedModelSelection(bot);
  const modelSelection = mergeSyncedModelSelection(shared, apply, offers, driverKind);
  if (modelSelection === shared) return {};
  const patch: Partial<PendingModelBot> = { modelSelection, usageMove: undefined };
  if ("modelPickId" in apply) patch.modelPickId = modelPickIdSchema.parse(apply.modelPickId);
  return patch;
}

/** Only the model fields the import plan allows move; the merged selection must still be one the instance offers. */
export function mergeSyncedModelSelection(
  current: ModelSelection,
  apply: Record<string, unknown>,
  offers: (instanceId: string, model: string) => boolean,
  driverKind?: (instanceId: string) => string | undefined,
): ModelSelection {
  const synced = "model" in apply ? apply.model : current.model;
  if (typeof synced !== "string" || !synced) return current;
  const instanceId = typeof apply.instanceId === "string" && apply.instanceId ? apply.instanceId : current.instanceId;
  const kind = driverKind?.(instanceId) ?? "";
  let model = savedModel(kind, synced);
  if (kind === "codex" && "model" in apply && portableSyncModel(kind, model) === PREVIOUS_CODEX_ASTRA.id) {
    const qualified = encodeCodexSelection(OFFICIAL_CODEX_PROVIDER, CODEX_ASTRA.id);
    model = [CODEX_ASTRA.id, qualified].find((id) => offers(instanceId, id)) ?? model;
  }
  if (!offers(instanceId, model)) {
    if (kind !== "codex") return current;
    const decoded = decodeCodexSelection(model);
    if (decoded.modelProvider !== OFFICIAL_CODEX_PROVIDER || !decoded.model) return current;
    model = model === decoded.model ? encodeCodexSelection(OFFICIAL_CODEX_PROVIDER, model) : decoded.model;
    if (!offers(instanceId, model)) return current;
  }
  const merged: ModelSelection = { ...current, instanceId, model };
  if ("effort" in apply) {
    if (isEffortLevel(apply.effort)) merged.effort = apply.effort;
    else delete merged.effort;
  }
  if (merged.effort) merged.effort = currentModelEffort(kind, merged.effort);
  if ("modelMode" in apply) {
    if (apply.modelMode === "automatic" || apply.modelMode === "pinned") merged.mode = apply.modelMode;
    else delete merged.mode;
  }
  return merged;
}

export interface ProfileImportSeen {
  signature: string;
  invalid: boolean;
  incomplete?: true;
  /** Avatar assets an op named before Drive delivered them. */
  missingAssets: string[];
}

export function profileImportDue(seen: ProfileImportSeen, signature: string, folder: string): boolean {
  if (signature !== seen.signature || seen.invalid) return true;
  return seen.missingAssets.some((asset) => readSyncAvatarAsset(folder, asset) !== null);
}

export function markSynced(synced: Record<string, string>, item: SyncEntityValues): void {
  for (const [field, value] of Object.entries(item.changes)) synced[syncedKey(item.entity, item.entityId, field)] = syncValueHash(value);
}

export function forgetSynced(synced: Record<string, string>, entity: SyncEntity, entityId: string): void {
  const prefix = `${entity}:${entityId}:`;
  for (const key of Object.keys(synced)) if (key.startsWith(prefix)) delete synced[key];
}

/** Marks only for fields the folder's change log holds, so a folder that never got this device's ops gets them. */
export function syncedInFolder(synced: Record<string, string>, folder: string): Record<string, string> {
  const read = readSyncOperations(folder);
  if (read.incomplete) return synced;
  const state = applySyncOperations(emptyProfileSyncState(), read.operations);
  return Object.fromEntries(Object.entries(synced).filter(([key]) =>
    key in state.fieldVersions || key.split(":").slice(0, 2).join(":") in state.tombstones));
}

/** Newest remote values another device wrote since the last sync; a field also edited here, or never synced, keeps the local value. */
export function remoteFieldsToApply(
  state: ProfileSyncState,
  deviceId: string,
  synced: Record<string, string>,
  entity: SyncEntity,
  entityId: string,
  remote: Record<string, unknown>,
  local: Record<string, unknown> | null,
): Record<string, unknown> {
  const apply: Record<string, unknown> = {};
  const editedHere = (field: string) => {
    if (!local) return false;
    if ((field === "avatarAsset" || field === "avatarCrop") && !("avatarAsset" in local)) return false;
    if (field === "avatarCrop" && originalPhotoCrop(synced, entityId, local)) return false;
    const base = synced[syncedKey(entity, entityId, field)];
    if (base !== undefined) return syncValueHash(local[field]) !== base;
    // A pre-auto-sync mapping keeps local values except defaults that never publish.
    return entity === "bot" && local[field] != null && !(field in LATER_BOT_DEFAULTS && valueEqual(local[field], LATER_BOT_DEFAULTS[field]));
  };
  for (const [field, value] of Object.entries(remote)) {
    const key = syncedKey(entity, entityId, field);
    if (field === "id" || state.fieldVersions[key]?.deviceId === deviceId) continue;
    const base = synced[key];
    if (syncValueHash(value) === base) continue;
    if (editedHere(field)) continue;
    apply[field] = value;
  }
  if (entity === "bot" && local) {
    const pickKey = syncedKey(entity, entityId, "modelPickId");
    const here = modelPickTime(local.modelPickId);
    const there = state.fieldVersions[pickKey];
    const pickedLater = here !== undefined && there && there.deviceId !== deviceId && synced[pickKey] !== syncValueHash(remote.modelPickId) &&
      (modelPickTime(remote.modelPickId) ?? there.recordedAt) > here;
    for (const fields of ONE_CHOICE) {
      if (fields === MODEL_CHOICE && !("modelPickId" in remote || "modelPickId" in local)) continue;
      const later = fields === MODEL_CHOICE && pickedLater;
      if (!later && !fields.some((field) => field in apply)) continue;
      const edited = !later && fields.some(editedHere);
      for (const field of fields) {
        if (edited) delete apply[field];
        else if (field in remote) apply[field] = remote[field];
      }
    }
  }
  return apply;
}

/** Agreement initializes a field. Only an import can replace its base, since an older log can agree with a pending edit. */
export function markImported(
  synced: Record<string, string>,
  entity: SyncEntity,
  entityId: string,
  remote: Record<string, unknown>,
  applied: Record<string, unknown>,
  local: Record<string, unknown>,
): void {
  for (const [field, value] of Object.entries(remote)) {
    if (field === "id") continue;
    const localHash = syncValueHash(local[field]);
    const key = syncedKey(entity, entityId, field);
    if (field in applied || (synced[key] === undefined && localHash === syncValueHash(value))) synced[key] = localHash;
  }
}

export interface BotDeletePlan {
  /** [localId, globalId] botMap entries to publish a delete for. */
  publish: Array<[string, string]>;
  /** Mapped bots missing here without an explicit delete; a lost bots.json must not delete them everywhere. */
  missing: number;
  pendingBotDeletes: string[];
}

/** Only an explicit delete publishes; a pending delete waits while its bot is still here and is dropped once no longer mapped. */
export function botDeletesToPublish(
  botMap: Record<string, string>,
  liveBotIds: ReadonlySet<string>,
  pendingBotDeletes: readonly string[],
): BotDeletePlan {
  const pending = new Set(pendingBotDeletes);
  const gone = Object.entries(botMap).filter(([localId]) => !liveBotIds.has(localId));
  const publish = gone.filter(([, globalId]) => pending.has(globalId));
  const waiting = Object.entries(botMap).filter(([localId, globalId]) => liveBotIds.has(localId) && pending.has(globalId));
  return { publish, missing: gone.length - publish.length, pendingBotDeletes: [...new Set(waiting.map(([, globalId]) => globalId))] };
}

/** Forgets a bot that is gone here, without publishing a delete for it. */
export function dropSyncedBot(botMap: Record<string, string>, synced: Record<string, string>, localId: string, globalId: string): void {
  if (botMap[localId] === globalId) delete botMap[localId];
  forgetSynced(synced, "bot", globalId);
}

export interface LocalSyncBot extends SyncBotMatchCandidate {
  changes: Record<string, unknown>;
}

export interface SyncedDeleteInput {
  tombstoned: boolean;
  markerMatches: boolean;
  hidden: boolean;
  vmRefused: boolean;
}

/** Delete, or hide when the Local VM refuses. A restored bot (marker set, not hidden) stays. */
export function syncedDeleteChoice(input: SyncedDeleteInput): "delete" | "hide" | "keep" {
  if (!input.tombstoned) return "keep";
  if (input.markerMatches && !input.hidden) return "keep";
  if (input.vmRefused) return "hide";
  return "delete";
}

export interface ProfileImportPlan {
  /** localId null means create; a localId missing here means create under that id. */
  bots: Array<{ globalId: string; localId: string | null; apply: Record<string, unknown> }>;
  /** Tombstoned bots to delete. A restored bot is not listed. */
  remove: Array<{ globalId: string; localId: string; tombstoneId: string }>;
  order: Record<string, unknown>;
}

export function planProfileImport(input: {
  state: ProfileSyncState;
  deviceId: string;
  workspaceId: string;
  synced: Record<string, string>;
  botMap: Record<string, string>;
  local: readonly LocalSyncBot[];
  localOrder: Record<string, unknown>;
  /** bots.json was lost: mapped bots missing here come back, except deletes not yet published. */
  restore?: boolean;
  pendingBotDeletes?: readonly string[];
  /** Sync ids in this PC's trash: never created or brought back here. */
  trashed?: readonly string[];
  /** Sync ids this PC's timer emptied and another PC restored: they come back whole, under their old id. */
  revive?: readonly string[];
}): ProfileImportPlan {
  const { state, deviceId, synced } = input;
  const botMap = { ...input.botMap };
  const byId = new Map(input.local.map((bot) => [bot.id, bot]));
  const plan: ProfileImportPlan = { bots: [], remove: [], order: {} };
  let restored = false;
  for (const remote of Object.values(state.bots)) {
    // a same-named unmapped bot was made separately; binding it by name would merge two bots
    const localId = localIdForSyncId(botMap, remote.id) ?? null;
    const live = localId !== null && byId.has(localId);
    if (!live && (remote.trashed === true || input.trashed?.includes(remote.id))) continue;
    if (localId && !live) {
      const revived = input.revive?.includes(remote.id) === true;
      // deleted here; its tombstone goes out on the next publish
      if (!revived && (!input.restore || input.pendingBotDeletes?.includes(remote.id))) continue;
      // every field, this device's own ops too: its copy went with bots.json
      const { id: _id, ...apply } = remote;
      plan.bots.push({ globalId: remote.id, localId, apply });
      if (!revived) restored = true;
      continue;
    }
    const apply = remoteFieldsToApply(state, deviceId, synced, "bot", remote.id, remote, localId ? byId.get(localId)!.changes : null);
    plan.bots.push({ globalId: remote.id, localId, apply });
  }
  for (const [key, tombstone] of Object.entries(state.tombstones)) {
    if (!key.startsWith("bot:")) continue;
    const globalId = key.slice("bot:".length);
    const localId = localIdForSyncId(botMap, globalId);
    if (!localId || !byId.has(localId)) continue;
    const markerMatches = synced[syncedKey("bot", globalId, "deleted")] === syncValueHash(tombstone.operationId);
    const choice = syncedDeleteChoice({
      tombstoned: true,
      markerMatches,
      hidden: byId.get(localId)!.hidden === true,
      vmRefused: false,
    });
    if (choice !== "delete") continue;
    plan.remove.push({ globalId, localId, tombstoneId: tombstone.operationId });
  }
  const remoteOrder = Object.fromEntries((["sectionOrder", "itemOrder"] as const)
    .filter((field) => state.fieldVersions[syncedKey("order", input.workspaceId, field)])
    .map((field) => [field, state.order[field]]));
  // a restored sidebar takes the shared order whole rather than publishing its rebuilt one
  plan.order = restored ? remoteOrder : remoteFieldsToApply(state, deviceId, synced, "order", input.workspaceId, remoteOrder, input.localOrder);
  return plan;
}
