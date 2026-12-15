// The Media tab's index of one chat: every picture and file on the active path,
// newest first and each once, columnar so thousands of files stay light on the wire.
import { stat } from "node:fs/promises";

import { mediaKey, messageRefs, showKind, type MediaRef } from "../src/lib/chat-media.ts";

import type { Message, Store } from "./store.ts";

export interface MediaIndex {
  /** Moves only when the list does, so an unchanged chat answers with `{ v }` alone. */
  v: string;
  ids: string[];
  /** Seconds. */
  at: number[];
  /** One MediaRef kind letter per file. */
  kind: string;
  name: string[];
  ref: string[];
  /** Bytes, when the attach tag or the disk says. */
  size: Array<number | null>;
  /** One sniffed type per `r` entry, in order: a room file's name may not say it is a clip. */
  type: string[];
}

type MediaList = Omit<MediaIndex, "v">;

// held per chat; the least recently asked go first
const HELD = 16;
const boot = Date.now().toString(36);
const refsOf = new WeakMap<Message, { roomId?: string; refs: MediaRef[] }>();
// rows read between turns: a 208k-row chat's list held the server ~150 ms in one go
const SLICE = 4096;

/** `roomId`: the room a hosted group keeps its files in, which its messages name. */
export async function buildMediaIndex(threadId: string, path: readonly Message[], roomId?: string): Promise<MediaList> {
  const index: MediaList = { ids: [], at: [], kind: "", name: [], ref: [], size: [], type: [] };
  const seen = new Set<string>();
  for (let i = path.length - 1; i >= 0; i--) {
    if (i % SLICE === 0 && i) await new Promise((resolve) => setImmediate(resolve));
    const message = path[i]!;
    let held = refsOf.get(message);
    if (!held || held.roomId !== roomId) refsOf.set(message, held = { roomId, refs: messageRefs(message, roomId) });
    for (const ref of held.refs) {
      const key = mediaKey(threadId, ref);
      if (seen.has(key)) continue;
      seen.add(key);
      index.ids.push(message.id);
      index.at.push(Math.floor(message.at / 1000));
      index.kind += ref.kind;
      index.name.push(ref.name);
      index.ref.push(ref.ref);
      index.size.push(ref.size ?? null);
      if (ref.kind === "r") index.type.push(ref.type ?? "");
    }
  }
  return index;
}

function same(a: MediaList, b: MediaList): boolean {
  return a.ids.length === b.ids.length && a.kind === b.kind && (["ids", "at", "name", "ref", "size", "type"] as const).every((column) => a[column].every((value, n) => value === b[column][n]));
}

async function linkedSizes(list: MediaList): Promise<MediaList> {
  await Promise.all(list.ref.map(async (ref, n) => {
    // a UNC path would authenticate to a remote host
    if (list.kind[n] !== "l" || showKind(ref) === "image" || /^[\\/]{2}/.test(ref)) return;
    list.size[n] = await stat(ref).then((info) => info.isFile() ? info.size : null, () => null);
  }));
  return list;
}

/** Builds a chat's index on its first ask and again only after that chat changes; a held index answers without reading the chat. */
export function createMediaIndex(store: Pick<Store, "activePath" | "onChange" | "groupByThread"> & Partial<Pick<Store, "onBeforeWrite">>, pathOf: (threadId: string) => readonly Message[] | Promise<readonly Message[]> = (threadId) => store.activePath(threadId)) {
  const held = new Map<string, MediaIndex>();
  const dirty = new Set<string>();
  const building = new Set<string>();
  // the build each held index came from, so a slower older build never replaces a newer one
  const builtBy = new WeakMap<MediaIndex, number>();
  let builds = 0;
  let count = 0;
  // The native chat publishes its own live messages without firing Store's turn listeners.
  store.onBeforeWrite?.(threadId => {
    if (held.has(threadId) || building.has(threadId)) dirty.add(threadId);
  });
  store.onChange((change) => {
    if (!("threadId" in change) || !(held.has(change.threadId) || building.has(change.threadId))) return;
    if (change.type === "thread.deleted") held.delete(change.threadId);
    else dirty.add(change.threadId);
  });
  return async (threadId: string, v?: string | null): Promise<MediaIndex | { v: string }> => {
    let index = held.get(threadId);
    if (!index || dirty.has(threadId)) {
      dirty.delete(threadId);
      building.add(threadId);
      const build = ++builds;
      const list = await Promise.resolve(pathOf(threadId)).then((path) => buildMediaIndex(threadId, path, store.groupByThread(threadId)?.hosted?.roomId)).then(linkedSizes).finally(() => building.delete(threadId));
      index = held.get(threadId);
      if (!index || (builtBy.get(index) ?? 0) < build) {
        if (!index || !same(index, list)) index = { v: `${boot}.${++count}`, ...list };
        builtBy.set(index, build);
      }
    }
    held.delete(threadId);
    held.set(threadId, index);
    if (held.size > HELD) held.delete(held.keys().next().value!);
    return v === index.v ? { v: index.v } : index;
  };
}
