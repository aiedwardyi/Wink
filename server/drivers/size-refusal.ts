import { saysTooLong } from "../../shared/too-long.ts";
import { newEventId, type ProviderAdapter, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput } from "../contracts.ts";

interface Turn {
  id: string;
  /** None for a turn the engine began by itself. */
  input?: SendTurnInput;
  ran: boolean;
  resumed: boolean;
  refused: boolean;
}

const acts = (event: RuntimeEvent) => event.type === "request.opened"
  || ((event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool")
  || (event.type === "item.completed" && event.itemType === "assistant_text" && Boolean(event.text.trim()));

/** A turn its model refuses as too long ends as `tooLong`, with at most one line of Wink's own. The engine's words never reach the chat. */
export function settleSizeRefusals(adapter: ProviderAdapter): void {
  const listeners = new Set<RuntimeEventListener>();
  const sent = new Map<string, SendTurnInput>();
  const turns = new Map<string, Turn>();
  const send = adapter.sendTurn.bind(adapter);
  const tell = (event: RuntimeEvent) => { for (const listener of listeners) listener(event); };

  adapter.onEvent((event) => {
    const { provider, threadId, turnId, createdAt } = event;
    if (event.type === "turn.started" && turnId && turns.get(threadId)?.id !== turnId) {
      const input = sent.get(threadId);
      sent.delete(threadId);
      turns.set(threadId, { id: turnId, input, ran: false, resumed: input?.resumeCursor !== undefined, refused: false });
    }
    const turn = turns.get(threadId);
    if (!turn || turnId !== turn.id) return tell(event);
    if (acts(event)) turn.ran = true;
    if (event.type === "session.started") turn.resumed = event.sessionId === turn.input?.resumeCursor;
    if (event.type === "runtime.error" && !event.safetyRefusal && saysTooLong(event.message)) {
      turn.refused = true;
      return;
    }
    if (event.type !== "turn.completed") return tell(event);
    turns.delete(threadId);
    if (event.ok || event.stopReason === "interrupted" || !(turn.refused || saysTooLong(event.stopReason ?? ""))) return tell(event);
    const message = turn.input?.tooLong?.(turn);
    if (message) tell({ eventId: newEventId(), provider, threadId, turnId, createdAt, type: "runtime.error", message });
    tell({ ...event, stopReason: null, promptAccepted: undefined, acceptedSession: undefined, tooLong: true });
  });

  adapter.onEvent = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  adapter.sendTurn = async (input) => {
    sent.set(input.threadId, input);
    try {
      return await send(input);
    } catch (error) {
      if (sent.get(input.threadId) === input) sent.delete(input.threadId);
      throw error;
    }
  };
}
