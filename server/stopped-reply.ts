import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";

/** Replay mark on a stopped row: the engine never finished it, so the next turn must not read it as a whole answer. */
export const STOPPED_PREFIX = "[You were stopped mid-reply; the person saw only this part] ";
const STOPPED_HEAD = "[Wink note, automated: your last reply was stopped before you finished it. The person saw only this part:]";

type Open = { turnId?: string; text: string; engine?: string; from?: Message["from"] };
export type StoppedRow = Pick<Message, "text" | "engine" | "from">;

/** Keeps each thread's reply block while it streams; a turn that ends before the block completes saves what was on screen. */
export function stoppedReplies(save: (threadId: string, row: StoppedRow) => void, speaker: (threadId: string) => Message["from"] | undefined = () => undefined) {
  const open = new Map<string, Open>();
  return {
    /** `cut` reads whether a turn.completed ended the turn early: stopped, failed or crashed. */
    observe(event: RuntimeEvent, cut: () => boolean) {
      if (event.type === "content.delta" && event.streamKind === "assistant_text") {
        const block = open.get(event.threadId);
        if (block && block.turnId === event.turnId) block.text += event.delta;
        else open.set(event.threadId, { turnId: event.turnId, text: event.delta, engine: event.provider, from: speaker(event.threadId) });
      } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
        open.delete(event.threadId);
      } else if (event.type === "turn.completed") {
        const block = open.get(event.threadId);
        // a stopped turn finishing after its replacement began must not take the new block
        if (!block || (event.turnId && block.turnId && block.turnId !== event.turnId)) return;
        open.delete(event.threadId);
        if (!block.text.trim() || !cut()) return;
        const row: StoppedRow = { text: block.text, engine: block.engine };
        if (block.from) row.from = block.from;
        save(event.threadId, row);
      }
    },
  };
}

/** A resumed session never got the words it was stopped in; carry the stopped rows since the last user turn. */
export function stoppedRepliesSinceLastUserTurn(messages: readonly Message[], excludeIds: ReadonlySet<string>, boundId?: string): string[] {
  const lines: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.id === boundId) break;
    if (excludeIds.has(message.id) || message.kind !== "text" || !message.text?.trim()) continue;
    if (message.role === "user" && !message.steered && !message.quick) break;
    if (message.role === "bot" && message.stopped) lines.unshift(message.text.trim());
  }
  return lines.length ? [[STOPPED_HEAD, ...lines].join("\n")] : [];
}
