import type { AskEnd } from "../shared/ask-end.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { hasSeat } from "../shared/council.ts";
import { isHandPickedEngineKind } from "../shared/model-selection.ts";
import { readVote } from "./rooms/verdict.ts";
import type { Message } from "./store.ts";
import { wasTyped } from "../shared/live-call.ts";

/** Replay mark on a stopped row: the engine never finished it, so the next turn must not read it as a whole answer. */
export const STOPPED_PREFIX = "[You were stopped mid-reply; the person saw only this part] ";
const STOPPED_HEAD = "[Wink note, automated: your last reply was stopped before you finished it. The person saw only this part:]";

/** A group member turn, set once as it starts: every row it saves takes its bot and line from here. An ask's own end row ends an ask turn. */
export type GroupTurn = { from: NonNullable<Message["from"]>; turnLineId?: string; ask: boolean; stopped?: true };
type Open = { turnId?: string; text: string; engine?: string; turn?: GroupTurn };
export type StoppedRow = Pick<Message, "text" | "engine" | "from" | "turnLineId" | "askEnd">;

/** Keeps each thread's reply block while it streams; a turn that ends before the block completes saves what was on screen. */
export function stoppedReplies(save: (threadId: string, row: StoppedRow) => void, speaker: (threadId: string) => GroupTurn | undefined = () => undefined) {
  const open = new Map<string, Open>();
  return {
    /** `cut` reads how a turn.completed ended the turn early: cancelled by Stop, failed by a crash or timeout; undefined when it finished. */
    observe(event: RuntimeEvent, cut: () => AskEnd | undefined) {
      if (event.type === "content.delta" && event.streamKind === "assistant_text") {
        const block = open.get(event.threadId);
        if (block && block.turnId === event.turnId) block.text += event.delta;
        else open.set(event.threadId, { turnId: event.turnId, text: event.delta, engine: event.provider, turn: speaker(event.threadId) });
      } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
        open.delete(event.threadId);
      } else if (event.type === "turn.completed") {
        const block = open.get(event.threadId);
        // a stopped turn finishing after its replacement began must not take the new block
        if (!block || (event.turnId && block.turnId && block.turnId !== event.turnId)) return;
        open.delete(event.threadId);
        const end = block.text.trim() ? cut() : undefined;
        if (!end) return;
        const row: StoppedRow = { text: block.text, engine: block.engine };
        const turn = block.turn;
        if (turn) Object.assign(row, { from: turn.from }, turn.ask ? {} : { askEnd: end, ...(turn.turnLineId ? { turnLineId: turn.turnLineId } : {}) });
        save(event.threadId, row);
      }
    },
  };
}

/** The row a finished group turn ends on: its last words, else its last picture. */
export function turnEndRow(rows: readonly Message[], turn: GroupTurn): Message | undefined {
  if (!turn.turnLineId) return undefined;
  const own = rows.filter((row) => row.role === "bot" && row.from?.botId === turn.from.botId && row.turnLineId === turn.turnLineId);
  return own.findLast((row) => row.kind === "text" && row.text?.trim() && !row.quick && !row.comm && !row.summarized) ?? own.findLast((row) => row.kind === "screen");
}

/** A completed group turn's stamp on its end row; `voted`: its bot has its answer to the question already. A cut turn ends as cut, so a line it posted before a tool never reads as its answer. */
export function turnEndStamp(rows: readonly Message[], turn: GroupTurn, cut: AskEnd | undefined, line?: Message | null, voted = false): { id: string; patch: Pick<Message, "turnEnd" | "askEnd" | "vote"> } | undefined {
  const row = turnEndRow(rows, turn);
  return row && { id: row.id, patch: { turnEnd: true, ...(cut && !turn.ask ? { askEnd: cut } : {}), ...(line?.council && hasSeat(line.council, turn.from.botId) && !cut && !voted && !isHandPickedEngineKind(row.engine) ? { vote: { ...readVote([row.text ?? ""], line.text ?? ""), full: true as const } } : {}) } };
}

/** A resumed session never got the words it was stopped in; carry the stopped rows since the last user turn. */
export function stoppedRepliesSinceLastUserTurn(messages: readonly Message[], excludeIds: ReadonlySet<string>, boundId?: string): string[] {
  const lines: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.id === boundId) break;
    if (excludeIds.has(message.id) || message.kind !== "text" || !message.text?.trim()) continue;
    if (wasTyped(message) && !message.steered && !message.quick) break;
    if (message.role === "bot" && message.stopped) lines.unshift(message.text.trim());
  }
  return lines.length ? [[STOPPED_HEAD, ...lines].join("\n")] : [];
}
