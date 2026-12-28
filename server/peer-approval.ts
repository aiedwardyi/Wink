// Harness-native peer-comm approval gate.
//
// A bot with `approvePeerComms = true` may not call ask_bot or
// delegate_bot without a human approving the specific contact. The
// approval rides on the same options-card flow provider permissions
// already use: a card pushed into the SOURCE bot's thread with a
// `requestId`, answered by the user via /api/bots/:id/respond (or
// /api/threads/:id/respond) which the harness intercepts via
// `resolvePeerComms` BEFORE forwarding to the provider adapter. That
// way nothing front-end has to learn about peer comms.
//
// "Always allow" rides on the existing per-bot `alwaysAllow` list. The
// card carries an ID-based `allowKey` and
// the user-facing Always-allow flow already mirrors that key back into
// `alwaysAllow`, so the two sides never disagree about what was granted.

import type { ServerResponse } from "node:http";
import { newId, type RequestOutcome } from "./contracts.ts";
import { json } from "./http-helpers.ts";
import { peerAllowKey, type PeerAction } from "./peer-approval-key.ts";
import type { BotRecord, Message, Store } from "./store.ts";

export { peerAllowKey } from "./peer-approval-key.ts";

export type AnswerOutcome = RequestOutcome | "forwarded" | "offline" | "forbidden";
export type AnswerRequest = (threadId: string, instanceId: string, requestId: string, behavior: "allow" | "deny" | "answer", message?: string, decidedFor?: { id: string; name: string }, source?: "desktop") => Promise<AnswerOutcome>;

export function sendAnswer(res: ServerResponse, outcome: AnswerOutcome) {
  if (outcome === "forbidden") return json(res, 403, { error: "forbidden" });
  if (outcome === "offline") return json(res, 503, { error: "Wink couldn't reach your PC. Check your connection." });
  return json(res, outcome === "forwarded" ? 202 : 200, { ok: true, outcome });
}

/** What a peer-approval helper needs from the outside world: the store
 * for thread append + persist, and the SSE broadcaster so the chat
 * updates without waiting for a refresh. */
export interface ApprovalBus {
  store: Store;
  /** SSE broadcast (kind: "message" envelope). */
  broadcast: (payload: Record<string, unknown>) => void;
}

interface Pending {
  resolve: (result: "allow" | "deny") => void;
  fromBotId: string;
  toBotId: string;
  message: string;
  /** Where the card lives, so answering it can settle it. A card that is
   * never settled keeps matching the client's "unanswered" filter, and the
   * composer stays disabled behind it — the thread is unusable from then on. */
  threadId: string;
  root?: string;
  messageId: string;
  bus: ApprovalBus;
}

/** Mark the card answered so the UI stops treating it as pending. Mirrors
 * what the `request.resolved` fold does for provider cards; a harness-native
 * card never emits that event, so it has to settle itself. */
function settleCard(pending: Pending, behavior: string, source: "user" | "system"): void {
  const existing = pending.bus.store.row(pending.threadId, pending.messageId);
  if (!existing?.card || existing.card.answered) return;
  pending.bus.store.patchMessage(pending.threadId, pending.messageId, {
    card: { ...existing.card, answered: behavior, dismissed: source !== "user" },
  });
}

/** requestId → pending ask. Lives only in memory — restarting the
 * server cancels every in-flight approval, like provider permissions do. */
const pendingComms = new Map<string, Pending>();

/** The narrow grant "always allow" remembers for a peer comm. Mirrored
 * back into `bot.alwaysAllow` when the user picks "Always allow" on the
 * card. */
function allowKeyAllowed(from: BotRecord, allowKey: string): boolean {
  return from.alwaysAllow?.includes(allowKey) ?? false;
}

function pushApprovalCard(
  bus: ApprovalBus,
  from: BotRecord,
  target: BotRecord,
  message: string,
  action: PeerAction,
  requestId: string,
  sourceThreadId: string,
): Message {
  const subtitle = message.length > 200 ? `${message.slice(0, 200)}…` : message;
  const note = bus.store.appendMessage(sourceThreadId, {
    role: "bot",
    kind: "options",
    card: {
      title: `@${from.name} wants to ${action === "ask_bot" ? "contact" : "delegate to"} @${target.name}`,
      subtitle,
      options: ["Allow", "Deny", "Always allow"],
      requestId,
      tool: action,
      allowKey: peerAllowKey(action, target.id),
      ...(bus.store.groupByThread(sourceThreadId) && { askerId: from.id }),
    },
  });
  return note;
}

/** Ask the user (in the source task thread) whether `from` may `action` `target`.
 * Resolves with `"allow"` or `"deny"`. If `from.alwaysAllow` already
 * covers the (action, target) pair, returns `"allow"` immediately
 * without a card. */
export function requestPeerApproval(
  bus: ApprovalBus,
  from: BotRecord,
  target: BotRecord,
  message: string,
  action: PeerAction,
  sourceThreadId = from.threadId,
  root?: string,
  requestId = newId(),
): Promise<"allow" | "deny"> {
  if (allowKeyAllowed(from, peerAllowKey(action, target.id))) {
    return Promise.resolve("allow");
  }
  return new Promise((resolve) => {
    // the card has to exist before the entry, so an answer or cancel can
    // always find it to settle
    const card = pushApprovalCard(bus, from, target, message, action, requestId, sourceThreadId);
    pendingComms.set(requestId, {
      resolve,
      fromBotId: from.id,
      toBotId: target.id,
      message,
      threadId: sourceThreadId,
      root,
      messageId: card.id,
      bus,
    });
  });
}

/** Called by the respond endpoints BEFORE forwarding to the provider
 * adapter. Returns true if the requestId belonged to a pending peer
 * approval (and resolves it); false if it was a provider request and
 * the endpoint should keep going. */
export function resolvePeerComms(
  _bus: ApprovalBus,
  requestId: string,
  behavior: string | undefined,
  card?: { threadId: string; cardId: string },
): boolean {
  const pending = pendingComms.get(requestId);
  if (!pending || (card && (pending.threadId !== card.threadId || pending.messageId !== card.cardId))) return false;
  pendingComms.delete(requestId);
  const allow = behavior === "allow";
  settleCard(pending, allow ? "allow" : "deny", "user");
  pending.resolve(allow ? "allow" : "deny");
  return true;
}

export function cancelPeerApproval(requestId: string): void {
  const pending = pendingComms.get(requestId);
  if (!pending) return;
  pendingComms.delete(requestId);
  settleCard(pending, "deny", "system");
  pending.resolve("deny");
}

/** Drop every approval waiting on a bot that no longer exists (or is being
 * deleted), denying it so the caller's turn doesn't hang. */
export function cancelPeerApprovalsFor(botId: string): void {
  for (const [requestId, pending] of [...pendingComms]) {
    if (pending.fromBotId === botId || pending.toBotId === botId) cancelPeerApproval(requestId);
  }
}

/** Deny every peer-communication approval owned by a thread whose turn was
 * interrupted. Patching the card alone is not enough: the in-memory promise
 * must resolve too, or the delegation queue waits forever. */
export function cancelPeerApprovalsForThread(threadId: string, fromBotId?: string, root?: string): void {
  for (const [requestId, pending] of pendingComms) {
    if (pending.threadId !== threadId || (root && pending.root !== root) || (fromBotId && pending.fromBotId !== fromBotId)) continue;
    cancelPeerApproval(requestId);
  }
}

/** Cards left on disk by a previous run can never be answered — their
 * in-memory approval died with the process. Settle them at boot so a
 * crashed run doesn't leave a thread with a permanently blocked composer. */
export function dismissStalePeerCards(bus: ApprovalBus, rows: Array<{ threadId: string; id: string }>, otherWriter?: (threadId: string, id: string) => string | null): number {
  let dismissed = 0;
  const threadIds = new Set([...bus.store.bots, ...bus.store.groups].flatMap((conversation) => [conversation.threadId, ...(conversation.tasks ?? []).map((task) => task.threadId)]));
  for (const row of rows) {
    if (!threadIds.has(row.threadId)) continue;
    // the ids come from boot-reads.ts and may be stale, so each card is read again by key
    const card = bus.store.row(row.threadId, row.id)?.card;
    if (!card?.requestId || card.answered || card.dismissed) continue;
    if (card.tool !== "ask_bot" && card.tool !== "delegate_bot") continue;
    if (pendingComms.has(card.requestId) || otherWriter?.(row.threadId, row.id)) continue;
    const patched = bus.store.patchRow(row.threadId, row.id, {
      card: { ...card, answered: "deny", dismissed: true },
    });
    if (patched) dismissed += 1;
  }
  return dismissed;
}
