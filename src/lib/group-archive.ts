// A shared group's older task, open to read only. The group itself stays on its shared thread.
import { useSyncExternalStore } from "react";

import type { Action, Group, Message } from "@/state/store-types";

export interface GroupArchive extends Pick<Group, "hasMore" | "olderCursor" | "facts" | "versions" | "quickQuotes"> {
  groupId: string;
  threadId: string;
  messages: Message[];
}

let archive: GroupArchive | null = null;
let ticket = 0;
const watchers = new Set<() => void>();

function set(next: GroupArchive | null) {
  if (next === archive) return;
  archive = next;
  for (const watcher of [...watchers]) watcher();
}

const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};

/** Taken before asking for a task; a newer ask, select or close makes its answer stale. */
export const groupTaskTicket = () => ++ticket;

/** A task the server opened: a shared group's goes here, any other group switches to it. */
export function showGroupTask(view: Group, dispatch: (action: Action) => void, asked: number): void {
  if (view.hosted) {
    if (asked === ticket) set({
      groupId: view.id, threadId: view.threadId, messages: view.messages ?? [],
      hasMore: view.hasMore, olderCursor: view.olderCursor, facts: view.facts, versions: view.versions, quickQuotes: view.quickQuotes,
    });
  } else dispatch({ type: "groupPatched", group: view });
}

export function prependGroupArchive(action: Extract<Action, { type: "olderMessages" }>): boolean {
  if (archive?.threadId !== action.threadId) return false;
  if ((archive.olderCursor ?? archive.messages[0]?.id) !== action.before) return true;
  const held = new Set(archive.messages.map((row) => row.id));
  set({
    ...archive, messages: [...action.messages.filter((row) => !held.has(row.id)), ...archive.messages],
    hasMore: action.hasMore, olderCursor: action.olderCursor,
    versions: { ...archive.versions, ...action.versions }, quickQuotes: { ...archive.quickQuotes, ...action.quickQuotes },
  });
  return true;
}

export function closeGroupArchive() {
  ticket++;
  set(null);
}

export function useGroupArchive(groupId: string): GroupArchive | null {
  const open = useSyncExternalStore(watch, () => archive);
  return open?.groupId === groupId ? open : null;
}
