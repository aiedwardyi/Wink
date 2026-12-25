// A turn that called no_reply_needed ends silent. Text the model still writes
// after it is a slip, unless the user wrote to that turn and must get a reply.
import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { webhookWork } from "./webhook-work.ts";
import { isVoiceLine } from "../shared/live-call.ts";
import { takenBack } from "../shared/open-question.ts";

// Claude names it mcp__agents__no_reply_needed, Codex bare; a shell command quoting it must not match.
export const QUIET_TOOL = /^(?:(?:mcp[_./:]+)?agents[_./:]+)?no_reply_needed$/;

const REACT_TOOL = /^(?:(?:mcp[_./:]+)?agents[_./:]+)?react$/;

/** A turn's rows without words that still answered: it chose to stay silent or left a card, or it only reacted and ended `ok`. */
export const choseSilence = (rows: readonly Message[], ok: boolean): boolean => rows.some((m) =>
  m.kind === "connector" || m.kind === "secret" || m.card?.askUser ||
  (m.tool?.ok !== false && (QUIET_TOOL.test(m.tool?.name ?? "") || (ok && REACT_TOOL.test(m.tool?.name ?? "")))));

export const failedRow = (m: Message) => m.kind === "activity" && Boolean(m.tool?.name.startsWith("error:"));

const typed = (m: Message) => m.role === "user" && m.kind === "text" && !webhookWork(m) && !takenBack(m) && !m.from?.botId;

/** Started by, or joined by, a message the user typed. Notes and spoken lines can land between a send and its start, so they are skipped. */
export function userInTurn(messages: readonly Message[], startedAt: number): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (isVoiceLine(m) || takenBack(m)) continue;
    if (m.at >= startedAt) {
      if (typed(m)) return true;
    } else if (m.role === "user" || m.kind === "text") return typed(m);
  }
  return false;
}

export function createQuietTurns(messages: (threadId: string) => readonly Message[]) {
  const started = new Map<string, { turnId?: string; at: number }>();
  const quiet = new Map<string, { turnId?: string; startedAt: number; pending: Set<string> }>();
  /** True when the event is text the user must not see. */
  return (event: RuntimeEvent): boolean => {
    const { threadId, turnId } = event;
    if (event.type === "turn.started") {
      started.set(threadId, { turnId, at: Date.now() });
      quiet.delete(threadId);
      return false;
    }
    if (event.type === "turn.completed") {
      if (started.get(threadId)?.turnId === turnId) started.delete(threadId);
      if (quiet.get(threadId)?.turnId === turnId) quiet.delete(threadId);
      return false;
    }
    if (event.type === "turn.stage" && event.stage === "system") {
      if (quiet.get(threadId)?.turnId === turnId) quiet.delete(threadId);
      return false;
    }
    if (event.type === "item.started" && event.itemType === "tool") {
      const current = quiet.get(threadId);
      if (QUIET_TOOL.test(event.title ?? "")) {
        const start = started.get(threadId);
        const pending = current !== undefined && current.turnId === turnId ? current.pending : new Set<string>();
        if (event.itemId) pending.add(event.itemId);
        quiet.set(threadId, { turnId, startedAt: start !== undefined && start.turnId === turnId ? start.at : 0, pending });
      } else if (current !== undefined && current.turnId === turnId && current.pending.size === 0) {
        // A later tool call after no_reply_needed finishes starts new work in the same turn.
        quiet.delete(threadId);
      }
      return false;
    }
    if (event.type === "item.completed" && event.itemType === "tool") {
      const current = quiet.get(threadId);
      if (current !== undefined && current.turnId === turnId && event.itemId) current.pending.delete(event.itemId);
      return false;
    }
    const text = (event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text");
    const turn = quiet.get(threadId);
    return text && turn !== undefined && turn.turnId === turnId && !userInTurn(messages(threadId), turn.startedAt);
  };
}

// "∅", "." or a lone emoji closing a woken turn reads as a stray symbol, not a report; "네", "好" and "5" are words.
const wordless = (text: string) => !/[\p{L}\p{N}]/u.test(text) || ([...text.trim()].length <= 1 && !/[\p{N}\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text));

const steered = (messages: readonly Message[], startedAt: number) => {
  for (let i = messages.length - 1; i >= 0 && messages[i]!.at >= startedAt; i--) if (typed(messages[i]!)) return true;
  return false;
};

/** A turn nobody typed into posts no reply without word content: its text is held while wordless and dropped if it ends so. */
export function createWordlessReplies(messages: (threadId: string) => readonly Message[]) {
  const dispatched = new Map<string, boolean>();
  const started = new Map<string, { turnId?: string; at: number; typed: boolean; released?: boolean }>();
  const held = new Map<string, { turnId?: string; text: string }>();
  const reply = (event: RuntimeEvent): RuntimeEvent | undefined => {
    const { threadId, turnId } = event;
    if (event.type === "turn.started") {
      // a turn no dispatch site named counts as typed, so it is never cut
      started.set(threadId, { turnId, at: Date.now(), typed: dispatched.get(threadId) ?? true });
      dispatched.delete(threadId);
    } else if (event.type === "turn.completed" && started.get(threadId)?.turnId === turnId) started.delete(threadId);
    const current = started.get(threadId);
    const start = current?.turnId === turnId ? current : undefined;
    const woken = () => start !== undefined && !start.typed && !steered(messages(threadId), start.at);
    if (event.type === "item.completed" && event.itemType === "assistant_text") {
      if (held.get(threadId)?.turnId === turnId) held.delete(threadId);
      if (start) start.released = false;
      return woken() && wordless(event.text) ? undefined : event;
    }
    if (event.type !== "content.delta" || event.streamKind !== "assistant_text") {
      if ((event.type === "item.started" || event.type.startsWith("turn.")) && held.get(threadId)?.turnId === turnId) held.delete(threadId);
      return event;
    }
    if (start?.released) return event;
    const prior = held.get(threadId);
    held.delete(threadId);
    const text = (prior && prior.turnId === turnId ? prior.text : "") + event.delta;
    if (woken() && wordless(text)) {
      held.set(threadId, { turnId, text });
      return undefined;
    }
    if (start) start.released = true;
    return text === event.delta ? event : { ...event, delta: text };
  };
  /** Who started the thread's next turn: a person typing, or a wake, routine, peer or chained hop. */
  return Object.assign(reply, { dispatched: (threadId: string, typed: boolean) => void dispatched.set(threadId, typed) });
}
