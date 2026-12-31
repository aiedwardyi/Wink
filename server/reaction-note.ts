// A mark the user puts on a reply while the bot works reaches it with its next step, behind a waiting memory note.
import { deliveredReactionKeys, reactedRows, reactionLines, reactionMarkKeys } from "../shared/reactions.ts";
import type { SendTurnInput } from "./contracts.ts";
import type { Store } from "./store.ts";

type StepNote = NonNullable<ReturnType<NonNullable<SendTurnInput["noteBack"]>>>;

// the engine reads a steered message at the same step, and only then do its marks count as told
const riding = new Set<readonly string[]>();

/** Marks a steered message carries stay out of the step's note until the returned call. */
export function rideAlong(keys: readonly string[]): () => void {
  riding.add(keys);
  return () => { riding.delete(keys); };
}

/** The user's marks on the bot's replies that the bot was not told yet. */
export function untoldMarks(store: Store, botId: string, threadId: string, userName: string): StepNote | undefined {
  if (!store.loaded(threadId)) return;
  const path = store.activePath(threadId);
  const rows = reactedRows(path).flatMap((row) => row.role === "bot" ? [{ ...row, reactions: row.reactions!.filter(({ by }) => by === "user") }] : []);
  const told = store.taskByThread(botId, threadId)?.reactionsDelivered ?? [];
  const delivered = new Set([...told, ...[...riding].flat()]);
  const text = reactionLines(rows, userName, { delivered });
  if (!text) return;
  return {
    text,
    given() {
      const keys = deliveredReactionKeys(rows, { delivered }).filter((key) => !delivered.has(key));
      // a mark taken off is news again when it comes back
      const now = new Set(reactionMarkKeys(path));
      const gone = told.filter((key) => !now.has(key));
      store.markReactionsDelivered(botId, threadId, [...told.filter((key) => now.has(key)), ...keys]);
      return () => {
        const since = store.taskByThread(botId, threadId)?.reactionsDelivered ?? [];
        store.markReactionsDelivered(botId, threadId, [...gone, ...since.filter((key) => !keys.includes(key))]);
      };
    },
  };
}

export function bothNotes(memory: StepNote | undefined, marks: StepNote | undefined): StepNote | undefined {
  if (!memory || !marks) return memory ?? marks;
  return {
    text: `${memory.text}\n\n${marks.text}`,
    given() {
      const missed = [memory.given(), marks.given()];
      return () => { for (const undo of missed) undo(); };
    },
  };
}
