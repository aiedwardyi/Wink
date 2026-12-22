import type { PeerForumContext } from "./guards.ts";

/** What a run of bots waking bots in groups carries from its first turn to its last, into every group it reaches. */
export interface RoomChain {
  /** Group posts that already woke a bot, as "thread from>to": each pair wakes once per group. */
  wakes: Set<string>;
  /** Someone other than this PC's owner started it. */
  guest: boolean;
  /** Forum scope of the chat it came from; missing when it started in this group. */
  forum?: PeerForumContext;
}

// keyed by the chain's spoken set, which every turn of one chain in one group shares
const chains = new WeakMap<Set<string>, RoomChain>();

/** The chain behind this spoken set; `start` begins it when the set is new. */
export function roomChain(spoken: Set<string>, start: () => RoomChain = () => ({ wakes: new Set(), guest: false })): RoomChain {
  let chain = chains.get(spoken);
  if (!chain) chains.set(spoken, chain = start());
  return chain;
}

/** The Forum scope of a turn that a teammate woke in this group. */
export function chainForum(spoken: Set<string>, hosted: boolean, threadId: string): PeerForumContext {
  return roomChain(spoken).forum ?? { scope: hosted ? "room" : "private", sourceThreadId: threadId };
}
