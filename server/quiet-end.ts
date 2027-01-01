// The CLI hands no_reply_needed's "ok" back and the model keeps calling it, so
// Wink ends the turn at the first result, unless the user wrote to that turn and got no card back.
import type { ProviderAdapter, RuntimeEvent } from "./contracts.ts";
import { QUIET_TOOL, steered, userInTurn, type RowsBack } from "./quiet-turn.ts";

const CARD_TOOL = /^(?:(?:mcp[_./:]+)?agents[_./:]+)?ask_user$/;

export function createQuietEnd(
  messages: (threadId: string) => RowsBack,
  adapter: (event: RuntimeEvent) => Pick<ProviderAdapter, "endTurn"> | undefined,
  held?: (threadId: string, botId?: string) => number | undefined,
  member?: (threadId: string) => string | undefined,
) {
  const started = new Map<string, { turnId?: string; at: number; asks: number[] }>();
  const calls = new Set<string>();
  const asking = new Map<string, number>();
  return (event: RuntimeEvent): void => {
    const { threadId, turnId } = event;
    if (event.type === "turn.started") started.set(threadId, { turnId, at: Date.now(), asks: [] });
    else if (event.type === "turn.completed") {
      if (started.get(threadId)?.turnId === turnId) started.delete(threadId);
      for (const open of [calls, asking]) for (const key of open.keys()) if (key.startsWith(`${turnId} `)) open.delete(key);
    } else if (event.type === "item.started" && event.itemType === "tool" && turnId && CARD_TOOL.test(event.title ?? "")) {
      asking.set(`${turnId} ${event.itemId}`, Date.now());
    } else if (event.type === "item.completed" && event.itemType === "tool" && turnId && asking.has(`${turnId} ${event.itemId}`)) {
      const key = `${turnId} ${event.itemId}`;
      const start = started.get(threadId);
      if (event.ok && start?.turnId === turnId) start.asks.push(asking.get(key)!);
      asking.delete(key);
    } else if (event.type === "item.started" && event.itemType === "tool" && turnId && QUIET_TOOL.test(event.title ?? "")) {
      calls.add(`${turnId} ${event.itemId}`);
    } else if (event.type === "item.completed" && event.itemType === "tool" && turnId && calls.delete(`${turnId} ${event.itemId}`)) {
      const start = started.get(threadId);
      const card = start?.asks.length;
      const since = start?.turnId === turnId ? start.at : 0;
      const botId = member?.(threadId);
      const posted = card && since ? messages(threadId).findLast((m) => m.at < since || Boolean(m.card?.askUser && m.from?.botId === botId)) : undefined;
      const queued = card && since ? held?.(threadId, botId) ?? 0 : 0;
      const registered = Math.max(queued, posted?.card?.askedAt ?? posted?.at ?? 0);
      const at = start?.asks.findLast(time => time <= registered);
      if (at && at >= since ? steered(messages(threadId), at) : userInTurn(messages(threadId), since)) return;
      void adapter(event)?.endTurn?.(threadId, turnId).catch(() => {});
    }
  };
}
