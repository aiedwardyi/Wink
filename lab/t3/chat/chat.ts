import { randomUUID } from "node:crypto";
import type { RuntimeEvent } from "../../../server/contracts.ts";
import type { Bot, InstanceInfo, Message, ModelSelection } from "../../../src/state/store-types.ts";

export type Send = {
  threadId: string;
  messageId: string;
  text: string;
  engine: string;
  model: string;
  mode: "queue" | "steer";
};
export type Receipt = { runId: string; delivery: "started" | "queued" | "steered" | "restarted" };
export type RunEvent = {
  threadId: string;
  messageId: string;
  runId: string;
  type: "delta" | "done" | "interrupted" | "waiting" | "error";
  text?: string;
};
export type OpenT3 = (options: { root: string; onEvent: (event: RunEvent) => void }) => Promise<{
  send: (input: Send) => Promise<Receipt>;
  stop: (target: { threadId: string; runId: string }) => Promise<void>;
  close: () => Promise<void>;
}>;

export class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const models = ["gpt-6.3-astra", "gpt-6.2-sol"];
export const instance: InstanceInfo = {
  instanceId: "codex", driverKind: "codex", displayName: "Codex",
  snapshot: { state: "available" },
  capabilities: { queueing: true },
  models: { default: models[0], options: models.map((id) => ({ id, label: id })) },
};

type Body = Record<string, unknown>;
type Attempt = {
  runId: string;
  turnId: string;
  row: Message;
  ids: Set<string>;
  partial: string;
  waiting: boolean;
};
type Publish = (frame: object) => void;
const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value);

function only(body: Body, keys: string[]) {
  if (Object.keys(body).some((key) => !keys.includes(key))) throw new Refusal(400, "Unsupported chat option");
}

function selection(value: unknown): ModelSelection {
  if (!value || typeof value !== "object") throw new Refusal(400, "Missing model");
  const input = value as Body;
  only(input, ["instanceId", "model", "mode"]);
  if (input.instanceId !== instance.instanceId || typeof input.model !== "string" || !models.includes(input.model)
    || (input.mode !== undefined && input.mode !== "pinned")) throw new Refusal(400, "Unsupported model selection");
  return { instanceId: instance.instanceId, model: input.model };
}

function runtimeFrame(turn: Attempt, event: { type: "turn.started" } | { type: "turn.completed"; ok: boolean }
  | { type: "content.delta"; streamKind: "assistant_text"; delta: string }) {
  return { kind: "runtime", event: {
    eventId: randomUUID(), provider: instance.driverKind, threadId, turnId: turn.turnId,
    createdAt: new Date().toISOString(), ...event,
  } satisfies RuntimeEvent };
}

export const threadId = "trial-thread";
export const botId = "trial-bot";

export async function openChat(openT3: OpenT3, root: string, publish: Publish) {
  let modelSelection: ModelSelection = { instanceId: instance.instanceId, model: models[0] };
  let pendingModelSelection: ModelSelection | null = null;
  let active: Attempt | undefined;
  let pending: { id: string; events: RunEvent[] } | undefined;
  let closed = false;
  let readAt = 0;
  let latest: Message | undefined;
  const messages: Message[] = [];
  const queued = new Map<string, Attempt>();
  const receipts = new Map<string, { key: string; body: object }>();
  const runtime = await openT3({ root, onEvent });

  const currentTurn = () => active ?? queued.values().next().value;

  function bot(): Bot & { trialMessage: string | null } {
    const current = currentTurn();
    return {
      id: botId, threadId, name: "Wink", title: "", description: "", notifications: false,
      color: "blue", unread: false, readAt, busy: Boolean(current),
      activity: current?.waiting ? "waiting-on-you" : current ? "working" : "idle",
      workingThreadId: current ? threadId : null,
      modelSelection, pendingModelSelection, trialMessage: current?.row.id ?? null,
      messages, activeLeafId: messages.at(-1)?.id ?? null,
    };
  }

  function announce() {
    if (!active && pendingModelSelection) {
      modelSelection = pendingModelSelection;
      pendingModelSelection = null;
    }
    const { messages: _, ...patch } = bot();
    publish({ kind: "bot", bot: patch });
  }

  function append(row: Message) {
    if (row.parentId === undefined) row.parentId = messages.at(-1)?.id ?? null;
    if (row.role === "user") latest = row;
    messages.push(row);
    publish({ kind: "message", threadId, message: row });
  }

  function replay(write: Publish) {
    if (!active) return;
    write(runtimeFrame(active, { type: "turn.started" }));
    if (active.partial) write(runtimeFrame(active, {
      type: "content.delta", streamKind: "assistant_text", delta: active.partial,
    }));
  }

  function finish(turn: Attempt, ok: boolean) {
    if (active !== turn) return;
    active = undefined;
    publish(runtimeFrame(turn, { type: "turn.completed", ok }));
  }

  function start(turn: Attempt) {
    if (active) finish(active, false);
    if (queued.delete(turn.row.id)) {
      const receipt = receipts.get(turn.row.id)!;
      receipt.body = { threadId, message: turn.row };
    }
    active = turn;
    append(turn.row);
    announce();
    publish({ kind: "turn.dispatch", threadId, createdAt: new Date().toISOString() });
    replay(publish);
  }

  function onEvent(event: RunEvent) {
    if (closed || event.threadId !== threadId) return;
    if (pending?.id === event.messageId) {
      pending.events.push(event);
      return;
    }
    const held = queued.get(event.messageId);
    const turn = held ?? active;
    if (!turn || turn.runId !== event.runId || !turn.ids.has(event.messageId)) return;
    if (event.type === "waiting") {
      if (!held && !turn.waiting) {
        turn.waiting = true;
        announce();
      }
      return;
    }
    if (held) {
      if (event.type === "interrupted") return removeQueued(held);
      start(held);
    }
    if (event.type === "delta") {
      if (typeof event.text !== "string") return;
      if (turn.waiting) {
        turn.waiting = false;
        announce();
      }
      turn.partial += event.text;
      publish(runtimeFrame(turn, { type: "content.delta", streamKind: "assistant_text", delta: event.text }));
      return;
    }
    if (event.type === "done" && typeof event.text === "string") {
      append({ id: randomUUID(), role: "bot", kind: "text", text: event.text, at: Date.now() });
    } else if (event.type === "error" || event.type === "done") {
      append({ id: randomUUID(), role: "bot", kind: "activity", at: Date.now(),
        tool: { name: "error: " + (event.text || "The run failed."), ok: false } });
    } else if (event.type !== "interrupted") return;
    finish(turn, event.type === "done" && typeof event.text === "string");
    announce();
  }

  function queuedRow({ row }: Attempt) {
    return { threadId, queueId: row.id, sendId: row.id, text: row.text, at: row.at, waited: row.waited };
  }

  function removeQueued(turn: Attempt) {
    if (!queued.delete(turn.row.id)) return;
    receipts.get(turn.row.id)!.body = { cancelled: true, threadId };
    publish({ kind: "queue.cancelled", botId, sends: [queuedRow(turn)] });
    announce();
  }

  async function send(body: Body, fork?: Message) {
    only(body, ["threadId", "sendId", "text", "deliver", "actedAt", "sendSeq", "sentAfterId", "locale"]);
    const { sendId, text, deliver } = body;
    if (body.threadId !== threadId || !validId(sendId) || typeof text !== "string" || !text.trim()
      || (deliver !== undefined && deliver !== "after")) throw new Refusal(400, "Unsupported send");
    const key = JSON.stringify([text, deliver]);
    const previous = receipts.get(sendId);
    if (previous) {
      if (previous.key !== key) throw new Refusal(409, "Message ID already used");
      return previous.body;
    }
    if (messages.some((row) => row.id === sendId)) throw new Refusal(409, "Message ID already used");
    const target = pendingModelSelection ?? modelSelection;
    const mode = currentTurn() && !deliver ? "steer" : "queue";
    const early: RunEvent[] = [];
    pending = { id: sendId, events: early };
    let receipt: Receipt;
    try {
      receipt = await runtime.send({ threadId, messageId: sendId, text, mode,
        engine: target.instanceId, model: target.model });
    } finally {
      pending = undefined;
    }
    if (!receipt || typeof receipt.runId !== "string" || !receipt.runId
      || !["started", "queued", "steered", "restarted"].includes(receipt.delivery)) {
      throw new Refusal(502, "Invalid delivery receipt");
    }
    const row: Message = {
      id: sendId, sendId, text, role: "user", kind: "text", at: Date.now(),
      parentId: fork?.parentId, waited: deliver === "after" || undefined,
    };
    const { delivery, runId } = receipt;
    const turn: Attempt = { runId, turnId: sendId, row, ids: new Set([sendId]), partial: "", waiting: false };
    const accepted = { key, body: delivery === "queued"
      ? { queued: true, threadId, queueId: sendId, actedAt: row.at }
      : { threadId, message: row } };
    receipts.set(sendId, accepted);
    if (delivery === "queued") {
      row.queueId = sendId;
      queued.set(sendId, turn);
      announce();
    } else {
      modelSelection = target;
      pendingModelSelection = null;
      if (delivery === "steered") row.steered = true;
      // Steering keeps the attempt. A restart can reuse its run ID but owns a new message.
      if (delivery === "steered" && active?.runId === runId) {
        active.ids.add(sendId);
        active.row = row;
        active.waiting = false;
        append(row);
        announce();
      } else start(turn);
    }
    for (const event of early) onEvent(event);
    return accepted.body;
  }

  function retry(id: string, body: Body) {
    only(body, ["text", "expectedSelection"]);
    if (active || queued.size || !latest || latest.id !== id || body.text !== latest.text
      || (body.expectedSelection !== undefined && (body.expectedSelection as Body)?.model !== modelSelection.model)) {
      throw new Refusal(409, "The chat has changed");
    }
    if (body.expectedSelection !== undefined) selection(body.expectedSelection);
    return send({ threadId, sendId: randomUUID(), text: latest.text }, latest);
  }

  async function stop(id: string | undefined, body: Body, queuedOnly = false) {
    only(body, ["threadId", "requireSettled"]);
    if (body.threadId !== undefined && body.threadId !== threadId) throw new Refusal(409, "Wrong thread");
    if (queuedOnly && id && active?.ids.has(id)) return { cancelled: false, running: true };
    const turn = queuedOnly ? id && queued.get(id) : currentTurn();
    if (!turn || turn.row.id !== id || (queuedOnly && turn.runId === active?.runId)) {
      throw new Refusal(409, "The requested turn is no longer current");
    }
    await runtime.stop({ threadId, runId: turn.runId });
    if (queued.has(id)) removeQueued(turn);
    else if (active === turn) {
      finish(turn, false);
      announce();
    }
    return queuedOnly ? { cancelled: true, send: queuedRow(turn) } : { stopped: true };
  }

  function patch(body: Body) {
    if (typeof body.readAt === "number") {
      only(body, ["readAt"]);
      readAt = Math.max(readAt, body.readAt);
    } else {
      only(body, ["modelSelection", "holdForSwitch"]);
      const choice = selection(body.modelSelection);
      if (active) pendingModelSelection = choice;
      else modelSelection = choice;
      announce();
    }
    return { bot: bot() };
  }

  return {
    send, stop, patch, retry, replay,
    snapshot() {
      return { bots: [bot()], groups: [], queued: { [threadId]: [...queued.values()].map(queuedRow) } };
    },
    async close() {
      closed = true;
      await runtime.close();
    },
  };
}
