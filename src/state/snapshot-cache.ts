// The last chat snapshot this browser saw, kept for a reload.
//
// Phone browsers discard a backgrounded tab and reload it on return. Without
// this, the reload paints the full-screen connecting state until the stream
// says hello and every transcript downloads. The live snapshot always
// replaces it; nothing here is acted on.
import { redactSecrets } from "../../server/redact.ts";
import type { Bot, ConfigStatus, Group, InstanceInfo, Message } from "./store";

export interface CachedSnapshot {
  bots: Bot[];
  groups: Group[];
  selectedId: string;
  /** The model chip's engine icon; absent in older caches. */
  instances?: InstanceInfo[];
  /** The sidebar's own photo and name until the config answers. */
  profile?: ConfigStatus["profile"];
}

export const SNAPSHOT_CACHE_KEY = "omb-snapshot-v3";
/** Older snapshots could contain unredacted user messages or transcript facts. */
const LEGACY_SNAPSHOT_CACHE_KEYS = ["omb-snapshot", "omb-snapshot-v2"];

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

const isProfile = (value: unknown) =>
  isRecord(value) && typeof value.name === "string" && typeof value.email === "string" && (value.avatarUrl === undefined || typeof value.avatarUrl === "string");

export function readSnapshotCache(explicit?: Storage): CachedSnapshot | null {
  try {
    const storage = store(explicit);
    for (const key of LEGACY_SNAPSHOT_CACHE_KEYS) storage?.removeItem(key);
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
      (parsed.profile !== undefined && !isProfile(parsed.profile))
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

/** Signed out: forgets the snapshot and refuses every later write from this page (pagehide, timers). */
export function dropSnapshotCache(explicit?: Storage): void {
  dropped = true;
  try {
    const storage = store(explicit);
    for (const key of [SNAPSHOT_CACHE_KEY, ...LEGACY_SNAPSHOT_CACHE_KEYS]) storage?.removeItem(key);
  } catch {
    /* blocked site data holds nothing to forget */
  }
}

/** Chat tails kept per save try, least needed first; -1 also gives up task lists and engine icons. The bot list and profile stay. */
const TRIMS = [Infinity, 10, 1, 0, -1];

function trimmed(snapshot: CachedSnapshot, keep: number): CachedSnapshot {
  if (keep === Infinity) return snapshot;
  const tail = <T extends { messages: Message[] }>(chat: T): T => ({ ...chat, messages: keep > 0 ? chat.messages.slice(-keep) : [], ...(keep < 0 && { tasks: undefined }) });
  return { ...snapshot, bots: snapshot.bots.map(tail), groups: snapshot.groups.map(tail), ...(keep < 0 && { instances: undefined }) };
}

export function writeSnapshotCache(snapshot: CachedSnapshot, explicit?: Storage): void {
  if (dropped) return;
  // The live snapshot rebuilds transcript facts and navigation.
  const cachedChat = <T extends Bot | Group>({
    facts: _facts, quickQuotes: _quickQuotes, versions: _versions, olderCursor: _cursor, ...chat
  }: T) => ({ ...chat, messages: redactMessages(chat.messages) });
  const redacted: CachedSnapshot = {
    ...snapshot,
    bots: snapshot.bots.map(cachedChat),
    groups: snapshot.groups.map(cachedChat),
  };
  for (const keep of TRIMS) {
    try {
      store(explicit)?.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(trimmed(redacted, keep)));
      return;
    } catch (error) {
      // over quota: shorter tails next; blocked: a reload just shows the connecting screen
      if (!(error instanceof DOMException && error.name === "QuotaExceededError")) return;
    }
  }
}
