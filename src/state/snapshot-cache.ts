// The last chat snapshot this browser saw, kept for a reload.
//
// Phone browsers discard a backgrounded tab and reload it on return. Without
// this, the reload paints the full-screen connecting state until the stream
// says hello and every transcript downloads. The live snapshot always
// replaces it; nothing here is acted on.
import { redactSecrets } from "../../server/redact.ts";
import type { JoinedRoomDetail } from "@/lib/joined-rooms";
import type { Bot, ConfigStatus, Group, InstanceInfo, Message } from "./store";

export interface CachedSnapshot {
  bots: Bot[];
  groups: Group[];
  selectedId: string;
  /** The model chip's engine icon; absent in older caches. */
  instances?: InstanceInfo[];
  /** The sidebar's own photo and name until the config answers. */
  profile?: ConfigStatus["profile"];
  /** The joined group shown last. */
  joinedRoom?: JoinedRoomDetail;
  /** Words a bot was still writing, by thread. */
  live?: Record<string, string>;
  liveItems?: Record<string, string>;
}

export const SNAPSHOT_CACHE_KEY = "omb-snapshot-v2";
/** Held user messages unredacted; dropped on the next read. */
const LEGACY_SNAPSHOT_CACHE_KEY = "omb-snapshot";

/** A private window or blocked site data throws on access. */
function store(explicit?: Storage): Storage | undefined {
  if (explicit) return explicit;
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isConversation = (value: unknown) =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.threadId === "string" &&
  Array.isArray(value.messages);

const isInstance = (value: unknown) =>
  isRecord(value) && typeof value.instanceId === "string" && typeof value.driverKind === "string";

const isJoinedRoom = (value: unknown) =>
  isRecord(value) && typeof value.roomId === "string" && isRecord(value.me) && Array.isArray(value.entries);

const isProfile = (value: unknown) =>
  isRecord(value) && typeof value.name === "string" && typeof value.email === "string" && (value.avatarUrl === undefined || typeof value.avatarUrl === "string");

export function readSnapshotCache(explicit?: Storage): CachedSnapshot | null {
  try {
    const storage = store(explicit);
    storage?.removeItem(LEGACY_SNAPSHOT_CACHE_KEY);
    const raw = storage?.getItem(SNAPSHOT_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      !Array.isArray(parsed.bots) ||
      !Array.isArray(parsed.groups) ||
      typeof parsed.selectedId !== "string" ||
      !parsed.bots.every(isConversation) ||
      !parsed.groups.every(isConversation) ||
      (parsed.instances !== undefined && !(Array.isArray(parsed.instances) && parsed.instances.every(isInstance))) ||
      (parsed.profile !== undefined && !isProfile(parsed.profile)) ||
      (parsed.joinedRoom !== undefined && !isJoinedRoom(parsed.joinedRoom)) ||
      [parsed.live, parsed.liveItems].some((items) => items !== undefined && !(isRecord(items) && Object.values(items).every((text) => typeof text === "string")))
    ) {
      return null;
    }
    // SAFETY: shape checked above; the next hydrate replaces every field.
    return parsed as unknown as CachedSnapshot;
  } catch {
    return null;
  }
}

// Each message is redacted once, not on every save. A message edited in place after that would
// reach storage with its new secret unredacted, so dev and test builds freeze it to make the edit throw.
const redacted = new WeakMap<Message, Message>();

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}

function redactMessage(message: Message): Message {
  let clean = redacted.get(message);
  if (!clean) {
    // SAFETY: redactSecrets keeps the shape and only rewrites string values.
    clean = redactSecrets(message) as Message;
    redacted.set(message, clean);
    if (import.meta.env.DEV) deepFreeze(message);
  }
  return clean;
}

const redactMessages = (messages: Message[]) => messages.map(redactMessage);

let dropped = false;
let revision = 0;

export function idleSnapshotCache(snapshot: CachedSnapshot) {
  const started = ++revision;
  const messages = [...snapshot.bots, ...snapshot.groups].flatMap(chat => [...chat.workerPermissions ?? [], ...chat.messages]);
  let next = 0;
  return (deadline?: IdleDeadline) => {
    // A pagehide save may already have written a newer snapshot.
    if (dropped || started !== revision) return true;
    const { scheduling } = navigator as Navigator & { scheduling?: { isInputPending?(options: { includeContinuous: boolean }): boolean } };
    const end = performance.now() + 6;
    while (true) {
      if (deadline && (deadline.timeRemaining() < 2 || performance.now() >= end || scheduling?.isInputPending?.({ includeContinuous: true }))) return false;
      if (next === messages.length) break;
      redactMessage(messages[next++]!);
    }
    writeSnapshotCache(snapshot);
    return true;
  };
}

/** Signed out: forgets the snapshot and refuses every later write from this page (pagehide, timers). */
export function dropSnapshotCache(explicit?: Storage): void {
  dropped = true;
  try {
    store(explicit)?.removeItem(SNAPSHOT_CACHE_KEY);
  } catch {
    /* blocked site data holds nothing to forget */
  }
}

/** Chat tails kept per save try, least needed first; -1 also gives up task lists and engine icons. The bot list and profile stay. */
const TRIMS = ["all", Infinity, 10, 1, 0, -1] as const;

function trimmed(snapshot: CachedSnapshot, keep: number): CachedSnapshot {
  const tail = <T extends { messages: Message[] }>(chat: T): T => ({ ...chat, earlierRequests: undefined, messages: keep === Infinity ? chat.messages : keep > 0 ? chat.messages.slice(-keep) : [], ...(keep < 0 && { tasks: undefined }) });
  const joinedRoom = keep === Infinity ? snapshot.joinedRoom : keep > 0 && snapshot.joinedRoom ? { ...snapshot.joinedRoom, entries: snapshot.joinedRoom.entries.slice(-keep), hasMore: true } : undefined;
  return { ...snapshot, live: undefined, liveItems: undefined, bots: snapshot.bots.map(tail), groups: snapshot.groups.map(tail), joinedRoom, ...(keep < 0 && { instances: undefined }) };
}

export function writeSnapshotCache(snapshot: CachedSnapshot, explicit?: Storage): void {
  if (dropped) return;
  revision++;
  const redacted: CachedSnapshot = {
    ...snapshot,
    bots: snapshot.bots.map((b) => ({ ...b, workerPermissions: b.workerPermissions && redactMessages(b.workerPermissions), messages: redactMessages(b.messages) })),
    groups: snapshot.groups.map((g) => ({ ...g, workerPermissions: g.workerPermissions && redactMessages(g.workerPermissions), messages: redactMessages(g.messages) })),
    // SAFETY: redactSecrets keeps the shape and only rewrites string values.
    joinedRoom: snapshot.joinedRoom && redactSecrets(snapshot.joinedRoom) as JoinedRoomDetail,
    live: snapshot.live && redactSecrets(snapshot.live) as Record<string, string>,
    liveItems: snapshot.liveItems && redactSecrets(snapshot.liveItems) as Record<string, string>,
  };
  for (const keep of TRIMS) {
    try {
      store(explicit)?.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(keep === "all" ? redacted : trimmed(redacted, keep)));
      return;
    } catch (error) {
      // over quota: shorter tails next; blocked: a reload just shows the connecting screen
      if (!(error instanceof DOMException && error.name === "QuotaExceededError")) return;
    }
  }
}
