type TurnEvent = { type: string; itemType?: string; streamKind?: string };

/** Whether a turn event starts or ends a real step: a tool, or a piece of the answer. The working line counts from the latest one.
 * `writing` is whether a piece of the answer is already under way, so its later text is no new step. Thinking and tool progress never are. */
export function isTurnStep(event: TurnEvent, writing: boolean): boolean {
  if (event.type === "content.delta") return event.streamKind === "assistant_text" && !writing;
  if (event.type === "item.started") return event.itemType === "tool";
  return event.type === "item.completed" && (event.itemType === "tool" || event.itemType === "assistant_text");
}

/** Whether a piece of the answer is under way after this event. A tool that ends beside it does not end it. */
export function writesAnswer(event: TurnEvent, writing: boolean): boolean {
  if (event.type === "content.delta") return writing || event.streamKind === "assistant_text";
  if (event.type === "turn.retrying" || (event.type === "item.started" && event.itemType === "tool")) return false;
  return writing && !(event.type === "item.completed" && event.itemType === "assistant_text");
}

/** A running turn's latest step on the server's clock, for a window that opens in the middle of it. */
export type LiveStep = { at: number; writing: boolean };
