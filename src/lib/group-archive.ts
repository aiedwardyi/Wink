// A shared group's older task, open to read only. The group itself stays on its shared thread.
import { useSyncExternalStore } from "react";

import type { Action, Group, Message } from "@/state/store-types";

export interface GroupArchive {
  groupId: string;
  threadId: string;
  messages: Message[];
  hasMore?: boolean;
  pageHead?: string;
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
  if (asked !== ticket) return;
  if (view.hosted) set({ groupId: view.id, threadId: view.threadId, messages: view.messages ?? [], hasMore: view.hasMore });
  else dispatch({ type: "groupPatched", group: view, taskResponse: true });
}

export const groupArchiveThread = (groupId: string) => archive?.groupId === groupId ? archive.threadId : undefined;

export function prependGroupArchive(page: Extract<Action, { type: "olderMessages" }>) {
  if (!archive || archive.threadId !== page.threadId) return false;
  if (archive.messages[0]?.id === page.before) {
    const held = new Set(archive.messages.map(message => message.id));
    const earlier = page.messages.filter(message => !held.has(message.id));
    set({ ...archive, messages: [...earlier, ...archive.messages], hasMore: page.hasMore, pageHead: archive.pageHead ?? page.before });
  }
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
