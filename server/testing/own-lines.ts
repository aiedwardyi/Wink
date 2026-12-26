// What index.ts's group turn functions share about each bot's own line, for tests that build them one at a time.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { plainAnswer } from "../../shared/open-question.ts";
import { fromVisitor } from "../../shared/room-routing.ts";
import { rowsFor } from "../replies.ts";
import { groupFolderLine } from "../room-lane.ts";
import { createOwnLines } from "../rooms/own-line.ts";
import { councilQuestion, RoomReplies } from "../rooms/question-replies.ts";
import type { Store } from "../store.ts";
import { asksHeardBy } from "../task-asks.ts";

type Queues = Map<string, Promise<void>>;

/** Reads and writes whichever queues the function under test was given last. */
class CurrentQueues extends Map<string, Promise<void>> {
  now: Queues = new Map();
  override get(id: string) { return this.now.get(id); }
  override set(id: string, run: Promise<void>) { this.now.set(id, run); return this; }
}

/** The part of a sliced function's scope these lines read. */
type Scope = { store?: Pick<Store, never>; roomReplies?: RoomReplies; groupQueues?: Queues };
const known = new WeakMap<Store, { queues: CurrentQueues; now: { replies: RoomReplies }; deps: ReturnType<typeof shared> }>();

const shared = (groupLines: ReturnType<typeof createOwnLines>, groupSpeakers: Map<string, { botId: string; name: string }>, turnCwdByThread: Map<string, string>) => ({
  notesOff: new Set<string>(), councilQuestion, groupLines, groupSpeakers, turnCwdByThread, groupFolderLine, plainAnswer, fromVisitor, guests: { here: "", quote: "" }, rowsFor, asksHeardBy, threadHasLiveTurn: () => false, replyingBots: () => [], openRoomTurns: new Set(), pushRoomStatus: () => {}, sharedLine: () => undefined, ownLineOver: () => {}, endUnstartedTurn: () => {}, hostShutdownStarted: false,
});

const source = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8").replace(/\r\n/g, "\n");
const roundAt = source.indexOf("\nfunction startGroupRound(");
const roundCode = ts.transpileModule(source.slice(roundAt, source.indexOf("\n}\n", roundAt) + 2), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

/** One set of lines per store: functions built apart still wait on each other. */
export function ownLineDeps(given: Scope) {
  // SAFETY: a test hands over a store, or the part of one its functions call.
  const store = (given.store ?? given) as Store;
  let entry = known.get(store);
  if (!entry) {
    const queues = new CurrentQueues();
    const groupSpeakers = new Map<string, { botId: string; name: string }>();
    const turnCwdByThread = new Map<string, string>();
    const now = { replies: new RoomReplies(store, () => {}) };
    const groupLines = createOwnLines({
      group: (id) => store.group?.(id),
      queues, get replies() { return now.replies; }, live: () => false, speaker: (slot) => groupSpeakers.get(slot), folder: (slot) => turnCwdByThread.get(slot), turn: () => undefined, row: () => undefined, closed: () => {},
    });
    entry = { queues, now, deps: shared(groupLines, groupSpeakers, turnCwdByThread) };
    known.set(store, entry);
  }
  if (given.roomReplies instanceof RoomReplies) entry.now.replies = given.roomReplies;
  if (given.groupQueues) entry.queues.now = given.groupQueues;
  const { deps } = entry;
  // the round a line starts reads the scope of the function that starts it
  const startGroupRound = (...args: unknown[]) => {
    const scope = { ...deps, ...given };
    return new Function(...Object.keys(scope), roundCode + "\nreturn startGroupRound;")(...Object.values(scope))(...args);
  };
  return { ...deps, startGroupRound };
}
