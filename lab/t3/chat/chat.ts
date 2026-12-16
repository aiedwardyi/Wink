import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { registerBranches, type Branch } from "./branches.ts";
import { isEffortLevel, type RuntimeEvent } from "../../../server/contracts.ts";
import { parsePasted } from "../../../server/send-idempotency.ts";
import { editBounds, movePastes } from "../../../shared/paste-spans.ts";
import { isEffortOffered } from "../../../shared/model-effort.ts";
import { sameModelSelection } from "../../../shared/model-selection.ts";
import { redactSecrets, redactSecretsInText, StreamSecretMasker } from "../../../shared/redact.ts";
import type { Bot, InstanceInfo, Message, ModelSelection } from "../../../src/state/store-types.ts";

export type Send = {
  spoken?: boolean;
  internal?: boolean;
  threadId: string;
  messageId: string;
  text: string;
  replyToId?: string;
  engine: string;
  model: string;
  effort?: ModelSelection["effort"];
  mode: "queue" | "steer";
};
export type Receipt = { runId: string; delivery: "started" | "queued" | "steered" | "restarted"; providerInstanceId?: string; userMessageId?: string };
export type RunEvent = {
  answerMessageId?: string;
  usage?: { input: number; output: number; cachedInput?: number };
  threadId: string;
  messageId: string;
  runId: string;
  attemptId?: string;
  attemptOrdinal?: number;
  type: "delta" | "done" | "interrupted" | "waiting" | "error" | "steer-confirmed" | "projection";
  text?: string;
  connectionLost?: true;
  usageLimit?: NonNullable<Message["tool"]>["usageLimit"];
  project?: (turnId: string, publish: Publish) => void;
};
export type OpenT3 = (options: { root: string; onEvent: (event: RunEvent) => void }) => Promise<{
  branch?: Branch;
  send: (input: Send, requester?: string) => Promise<Receipt>;
  stop: (target: { threadId: string; runId: string; messageId: string; cancelOnly: boolean;
    pending: { runId: string; messageId: string }[] }, requester?: string) => Promise<void | string[]>;
  close: () => Promise<void>;
}>;

export class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function scripted(engine: string, models: string[]): InstanceInfo {
  return {
    instanceId: engine, driverKind: engine, displayName: engine === "codex" ? "Codex" : "ACP",
    snapshot: { state: "available" },
    capabilities: { queueing: true },
    models: { default: models[0], options: models.map((id) => ({ id, label: id, custom: true })) },
  };
}

export const instance = scripted("codex", ["gpt-5.4", "gpt-5.5"]);
const acp = scripted("acp", ["scripted"]);

type Body = Record<string, unknown>;
type Attempt = {
  startedAt: number;
  hidden?: boolean;
  parked?: boolean;
  requester?: string;
  runId: string;
  attemptId?: string;
  ordinal?: number;
  provider: string;
  providerInstanceId?: string;
  turnId: string;
  row: Message & { trialSelection: ModelSelection; trialContinuesStream?: true };
  ids: Set<string>;
  partial: string;
  waiting: boolean;
};
type Publish = (frame: object, page?: string) => void;
const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value);

function only(body: Body, keys: string[]) {
  if (Object.keys(body).some((key) => !keys.includes(key))) throw new Refusal(400, "Unsupported chat option");
}

// Real T3 catalogs define efforts per model. Only the legacy fixtures have instance-wide levels.
export function offered(profile: InstanceInfo, model: string, effort: unknown, optionId?: string) {
  if (!isEffortLevel(effort)) return false;
  const options = profile.models.options;
  const entry = options.find(row => row.id === model);
  if (!entry) return false;
  if (options.some(row => "effortOptionId" in row || "effortLevels" in row)) {
    if (!("effortOptionId" in entry) || typeof entry.effortOptionId !== "string" ||
        (optionId !== undefined && entry.effortOptionId !== optionId) ||
        !("effortLevels" in entry) || !Array.isArray(entry.effortLevels)) return false;
    return isEffortOffered(profile.driverKind, model, effort, entry.effortLevels);
  }
  return isEffortOffered(profile.driverKind, model, effort, profile.capabilities?.effortLevels);
}

function selection(value: unknown, profiles: readonly InstanceInfo[]): ModelSelection {
  if (!value || typeof value !== "object") throw new Refusal(400, "Missing model");
  const input = value as Body;
  only(input, ["instanceId", "model", "mode", "effort"]);
  const { instanceId, model, effort } = input;
  const profile = profiles.find(item => item.instanceId === instanceId);
  if (!profile || typeof instanceId !== "string" || !instanceId.trim()
    || profile.snapshot.state !== "available" || profile.snapshot.authenticated === false
    || typeof model !== "string" || !model.trim() || !profile.models.options.some(option => option.id === model)
    || (input.mode !== undefined && input.mode !== "pinned")) throw new Refusal(400, "Unsupported model selection");
  if (effort === undefined) return { instanceId, model };
  if (!isEffortLevel(effort) || !offered(profile, model, effort)) {
    throw new Refusal(400, "Unsupported effort");
  }
  return { instanceId, model, effort };
}

function frameFor(threadId: string, turn: Attempt, event: { type: "turn.started" } | { type: "turn.completed"; ok: boolean; usage?: RunEvent["usage"] }
  | { type: "content.delta"; streamKind: "assistant_text"; delta: string }) {
  return { kind: "runtime", event: {
    eventId: randomUUID(), provider: turn.provider, threadId, turnId: turn.turnId,
    providerInstanceId: turn.providerInstanceId ?? turn.row.trialSelection.instanceId,
    createdAt: new Date(event.type === "turn.started" ? turn.startedAt : Date.now()).toISOString(), ...event,
  } satisfies RuntimeEvent };
}

export const threadId = "trial-thread";
export const botId = "trial-bot";
const trial = { botId, threadId };

export type ChatOptions = {
  protectOutput?: boolean;
  takeHistory?: boolean;
  editPrompts?: boolean;
  rewind?: (prompt: Message, sendId: string, text: string) => Promise<{
    receipt(): Receipt | "pending" | undefined;
    commit(): void;
    undo(): Promise<void>;
  }>;
  replyKey?: (id: string) => string | undefined;
  onTurnMessage?: (runId: string, row: Message) => void;
  identity?: { botId: string; threadId: string };
  sidebar?: true;
  engine?: "codex" | "acp";
  queueHeld?: (runId: string) => boolean | undefined;
  resumed?: (engine: string) => void;
  onDelta?: (event: RunEvent, partial: string) => void;
  live?: {
    preferences?: { instances: () => readonly InstanceInfo[]; selection: () => ModelSelection; pick: (value: ModelSelection) => void };
    instances: InstanceInfo[];
    selection: ModelSelection;
    history?: Message[];
    onMessages?: (rows: Message[]) => void;
    connection?: {
      replay: (write: Publish, page: string) => void;
      finish: (runId: string) => void;
      pickedUp: (messageId: string) => void;
    };
  };
};

export async function openChat(openT3: OpenT3, root: string, publish: Publish, options: ChatOptions = {}) {
  const { botId, threadId } = options.identity ?? trial;
  const runtimeFrame = frameFor.bind(null, threadId);
  const { engine = "codex", onDelta, live } = options;
  if (engine !== "codex" && engine !== "acp") throw new Refusal(400, "Unsupported trial engine");
  if (live !== undefined && (!Array.isArray(live?.instances) || (!live.preferences && !live.instances.length) ||
      new Set(live.instances.map(item => item.instanceId)).size !== live.instances.length)) {
    throw new Refusal(400, "Invalid live instances");
  }
  const profiles = live ? live.instances : [engine === "acp" ? acp : instance];
  const preferences = live?.preferences;
  let selected = preferences?.selection() ?? (live ? selection(live.selection, profiles)
    : { instanceId: engine, model: profiles[0].models.default });
  const choice = () => preferences?.selection() ?? selected;
  const available = () => preferences?.instances() ?? profiles;
  let active: Attempt | undefined;
  let stopping: RunEvent[] | undefined;
  let closed = false;
  let readAt = 0;
  let messages: Message[] = options.takeHistory ? live?.history ?? [] : structuredClone(live?.history ?? []);
  let output = options.protectOutput ? new StreamSecretMasker() : undefined;
  const paneReports = new Map<string, Message[]>();
  let latest = messages.findLast(row => row.role === "user");
  const queued = new Map<string, Attempt>();
  const receipts = new Map<string, { key: string; body: object }>();
  const questions = new Map<string, Message>();
  const unacknowledged = new Map<string, { signature: string; events: RunEvent[] }>();
  const runtime = await openT3({ root, onEvent });

  // Stop can leave the engine's queue on hold. Keep those drafts with their
  // senders without treating them as work until the queue actually resumes.
  const currentTurn = () => active ?? Array.from(queued.values()).find(turn => !turn.parked);

  function refreshQueue() {
    let changed = false;
    for (const turn of queued.values()) {
      const held = options.queueHeld?.(turn.runId);
      if (held === undefined || held === !!turn.parked) continue;
      turn.parked = held;
      if (!held && turn.providerInstanceId) options.resumed?.(turn.providerInstanceId);
      changed = true;
    }
    if (changed) announce();
  }

  function bot(): Bot & { trialMessage: string | null } {
    const current = currentTurn();
    const next = choice();
    const modelSelection = current?.row.trialSelection ?? next;
    const pendingModelSelection = sameModelSelection(modelSelection, next) ? null : next;
    return {
      id: botId, threadId, name: "Wink", title: "", description: "", notifications: false,
      color: "blue", unread: false, readAt, busy: Boolean(current),
      activity: current?.waiting ? "waiting-on-you" : current ? "working" : "idle",
      workingThreadId: current ? threadId : null,
      turnStartedAt: active?.startedAt,
      modelSelection, pendingModelSelection, trialMessage: current?.row.id ?? null,
      trialAccountId: current?.providerInstanceId ?? null,
      messages, activeLeafId: messages.at(-1)?.id ?? null,
    };
  }

  function announce() {
    const { messages: _, ...patch } = bot();
    publish({ kind: "bot", bot: patch });
  }

  function append(row: Message, runId?: string) {
    if (output && row.from && row.text) row.text = redactSecretsInText(row.text);
    if (row.parentId === undefined) row.parentId = messages.at(-1)?.id ?? null;
    if (row.role === "user") latest = row;
    messages.push(row);
    if (runId) options.onTurnMessage?.(runId, row);
    publish({ kind: "message", threadId, message: row });
    live?.onMessages?.(structuredClone(messages));
  }

  function protectedFrame(frame: Parameters<Publish>[0]) {
    // SAFETY: a frame is an object at the root, where the filter only rewrites its fields.
    return redactSecrets(frame) as Parameters<Publish>[0];
  }

  // Wink's own chat keeps a question in the transcript as a card row, not in the activity feed.
  function project(frame: object, page?: string) {
    if (output) frame = protectedFrame(frame);
    const event = (frame as { kind?: string; event?: Record<string, unknown> }).kind === "runtime"
      ? (frame as { event: Record<string, unknown> }).event : undefined;
    const requestId = event?.requestId as string;
    if (event?.type === "request.opened" && event.requestType === "question") {
      const row: Message = { id: randomUUID(), role: "bot", kind: "options", at: Date.now(), card: {
        title: "Your bot has a question", subtitle: event.summary as string, options: event.choices as string[], requestId,
      } };
      questions.set(requestId, row);
      if (options.identity) publish(frame, page);
      return append(row);
    }
    const row = event?.type === "request.resolved" && questions.get(requestId);
    if (!row) return publish(frame, page);
    questions.delete(requestId);
    if (options.identity) publish(frame, page);
    row.card = { ...row.card!, answered: event.behavior as string, dismissed: event.source !== "user" };
    publish({ kind: "message.patch", threadId, message: row });
    live?.onMessages?.(structuredClone(messages));
  }

  function replay(write: Publish, page?: string) {
    if (!active) return;
    write(runtimeFrame(active, { type: "turn.started" }));
    if (active.partial) write(runtimeFrame(active, {
      type: "content.delta", streamKind: "assistant_text", delta: active.partial,
    }));
    if (page) live?.connection?.replay(output ? (frame, target) => write(protectedFrame(frame), target) : write, page);
  }

  function finish(turn: Attempt, ok: boolean, usage?: RunEvent["usage"], retrying = false) {
    if (active !== turn) return;
    live?.connection?.finish(turn.runId);
    active = undefined;
    publish({ ...runtimeFrame(turn, { type: "turn.completed", ok, ...(usage && { usage }) }), ...(retrying && { retrying }) });
  }

  function delta(turn: Attempt, text: string) {
    if (!text) return;
    turn.partial += text;
    publish(runtimeFrame(turn, { type: "content.delta", streamKind: "assistant_text", delta: text }));
  }

  function endOutput(turn: Attempt) {
    if (!output) return;
    delta(turn, output.flush());
    output = new StreamSecretMasker();
  }

  function keepPartial(turn: Attempt, retrying = false) {
    endOutput(turn);
    if (turn.partial.trim() || options.identity) {
      append({ id: randomUUID(), role: "bot", kind: "text", text: turn.partial, stopped: true, at: Date.now() }, turn.runId);
    }
    finish(turn, false, undefined, retrying);
  }

  function interrupt(turn: Attempt) {
    keepPartial(turn);
    announce();
  }

  function start(turn: Attempt) {
    if (active) keepPartial(active);
    if (queued.delete(turn.row.id)) {
      turn.startedAt = Date.now();
      live?.connection?.pickedUp(turn.row.id);
      const receipt = receipts.get(turn.row.id)!;
      receipt.body = { threadId, message: turn.row };
    }
    active = turn;
    if (turn.hidden) latest = undefined;
    else append(turn.row, turn.runId);
    announce();
    publish({ kind: "turn.dispatch", threadId, createdAt: new Date(turn.startedAt).toISOString() });
    replay(publish);
  }

  function onEvent(event: RunEvent) {
    if (closed || event.threadId !== threadId) return;
    if (stopping) {
      stopping.push(event);
      return;
    }
    const pending = unacknowledged.get(event.messageId);
    if (pending) {
      pending.events.push(event);
      return;
    }
    const held = queued.get(event.messageId);
    const turn = held ?? active;
    if (!turn || turn.runId !== event.runId || !turn.ids.has(event.messageId)) return;
    // A transport failure cannot establish pickup or cancellation. Retain the owner's receipt.
    if (held && event.type === "error" && event.connectionLost) return;
    if (event.type === "projection" && (!live?.connection || !event.project || turn.row.id !== event.messageId)) return;
    if (event.type === "steer-confirmed" && (held || turn.row.id !== event.messageId ||
        turn.ids.size < 2 || turn.row.steered || !event.attemptId ||
        (turn.attemptId && event.attemptId !== turn.attemptId))) return;
    if (event.attemptId && event.attemptOrdinal !== undefined) {
      if (!Number.isSafeInteger(event.attemptOrdinal) || event.attemptOrdinal < 0 ||
          (turn.attemptId === event.attemptId && turn.ordinal !== event.attemptOrdinal)) return;
      if (turn.attemptId && turn.attemptId !== event.attemptId) {
        if (event.attemptOrdinal <= turn.ordinal! || turn.row.id !== event.messageId) return;
        keepPartial(turn, true);
        turn.turnId = event.attemptId;
        turn.partial = "";
        turn.ids = new Set([event.messageId]);
        turn.waiting = false;
        active = turn;
        announce();
        replay(publish);
      }
      turn.attemptId = event.attemptId;
      turn.ordinal = event.attemptOrdinal;
    } else if (live && (turn.attemptId || event.attemptId || event.attemptOrdinal !== undefined)) return;
    if (event.type === "steer-confirmed") {
      turn.row.steered = true;
      publish({ kind: "message.patch", threadId, message: turn.row });
      live?.onMessages?.(structuredClone(messages));
      return;
    }
    if (event.type === "waiting") {
      if (held && live && !active) start(held);
      if (turn === active && !turn.waiting) {
        turn.waiting = true;
        announce();
      }
      return;
    }
    if (held) {
      if (event.type === "interrupted") return removeQueued(held);
      start(held);
    }
    if (event.type === "projection") {
      event.project!(turn.turnId, project);
      return;
    }
    if (event.type === "delta") {
      if (typeof event.text !== "string") return;
      if (turn.waiting) {
        turn.waiting = false;
        announce();
      }
      const text = output ? output.push(event.text) : event.text;
      delta(turn, text);
      onDelta?.({ ...event, text }, turn.partial);
      return;
    }
    if (event.type === "interrupted") return interrupt(turn);
    endOutput(turn);
    if (output && event.text) event = { ...event, text: redactSecretsInText(event.text) };
    if (event.type === "done" && typeof event.text === "string") {
      const call = turn.row.call;
      append({ id: randomUUID(), role: "bot", kind: "text", text: event.text, at: Date.now(),
        ...(call?.sameBot && { call: { ...call, messageId: event.answerMessageId } }) }, turn.runId);
    } else if (event.type === "error" || event.type === "done") {
      if (event.type === "error" && event.connectionLost) keepPartial(turn);
      append({ id: randomUUID(), role: "bot", kind: "activity", at: Date.now(),
        tool: { name: "error: " + (event.text || "The run failed."), ok: false,
          ...(event.usageLimit && { usageLimit: event.usageLimit }) } });
    } else return;
    finish(turn, event.type === "done" && typeof event.text === "string", event.usage);
    announce();
  }

  function queuedRow({ row }: Attempt) {
    return { threadId, queueId: row.id, sendId: row.id, text: row.text, at: row.at, waited: row.waited,
      ...(row.pasted && { pasted: row.pasted }), ...(row.replyToId && { replyToId: row.replyToId }) };
  }

  function removeQueued(turn: Attempt) {
    if (!queued.delete(turn.row.id)) return;
    receipts.get(turn.row.id)!.body = { cancelled: true, threadId };
    publish({ kind: "queue.cancelled", botId, sends: [queuedRow(turn)] }, live?.connection && turn.requester);
    announce();
  }

  async function dispatch(body: Body, requester?: string, fork?: Message, display?: {
    typed?: boolean; hidden?: boolean; text?: string; from?: Message["from"]; comm?: Message["comm"]; call?: Message["call"];
  }) {
    only(body, ["threadId", "sendId", "text", "pasted", "replyToId", "deliver", "actedAt", "sendSeq", "sentAfterId", "locale", "headerSelection"]);
    const { sendId, text, deliver } = body;
    if (body.threadId !== threadId || !validId(sendId) || typeof text !== "string" || !text.trim()
      || (deliver !== undefined && deliver !== "after")) throw new Refusal(400, "Unsupported send");
    const replyToId = fork?.replyToId ?? body.replyToId;
    if (replyToId !== undefined && !validId(replyToId)) throw new Refusal(400, "replyToId must be a message id");
    const key = JSON.stringify([text, replyToId, deliver, live?.connection && requester]);
    const previous = receipts.get(sendId);
    if (previous) {
      if (previous.key !== key) throw new Refusal(409, "Message ID already used");
      return previous.body;
    }
    if (messages.some(row => row.id === sendId || row.sendId === sendId)) throw new Refusal(409, "Message ID already used");
    if (replyToId && !messages.some(row => row.id === replyToId && row.kind === "text" && row.text?.trim())) {
      throw new Refusal(404, "the message being replied to is no longer available");
    }
    const catalog = available();
    const target = selection(body.headerSelection ?? choice(), catalog);
    const profile = catalog.find(item => item.instanceId === target.instanceId)!;
    const current = currentTurn();
    const mode = current && !deliver ? "steer" : "queue";
    if (live?.connection && mode === "steer" && current?.requester !== requester) {
      throw new Refusal(403, "Steer requires the initiating page");
    }
    if (live && current && mode === "steer" && !sameModelSelection(current.row.trialSelection, target)) {
      throw new Refusal(409, "Cannot change the model or effort of a live steer");
    }
    // Keep early events with the original request until its receipt identifies the run.
    const signature = JSON.stringify([key, target, mode, current?.row.id, current?.attemptId, messages.at(-1)?.id]);
    const pending = unacknowledged.get(sendId);
    if (pending && pending.signature !== signature) {
      throw new Refusal(409, "Previous delivery unconfirmed. The chat has changed.");
    }
    const edit = fork && await options.rewind?.(fork, sendId, text);
    const early = pending?.events ?? [];
    unacknowledged.set(sendId, { signature, events: early });
    const startedAt = Date.now();
    const recover = async (error: Error & { refused?: boolean }): Promise<Receipt> => {
      // A lost response can follow a durable acceptance. Never resend it or abandon its engine thread.
      const saved = edit?.receipt();
      if (saved && saved !== "pending") return saved;
      if (saved === "pending") edit?.commit();
      else {
        if (edit || error instanceof Refusal || error?.refused) unacknowledged.delete(sendId);
        if (edit) await edit.undo();
      }
      throw error;
    };
    let receipt = await runtime.send({ threadId, messageId: sendId, text, mode,
      // A spoken message has a call tag but is still a visible user send.
      ...(display && !display.typed && (display.call && display.text === undefined && !display.hidden ? { spoken: true } : { internal: true })),
      ...(replyToId && { replyToId }),
      engine: target.instanceId, model: target.model,
      ...(target.effort !== undefined && { effort: target.effort }) }, requester).catch(recover);
    if (!receipt || typeof receipt.runId !== "string" || !receipt.runId
      || !["started", "queued", "steered", "restarted"].includes(receipt.delivery)) {
      const error = new Refusal(502, "Invalid delivery receipt");
      if (!edit) throw error;
      receipt = await recover(error);
    }
    edit?.commit();
    const visible = display?.hidden ? "" : display?.text ?? text;
    const marks = fork?.pasted && fork.text
      ? movePastes(fork.pasted, editBounds(fork.text, visible), visible.length - fork.text.length)
      : body.pasted;
    const pasted = parsePasted(marks, visible);
    const row: Attempt["row"] = {
      trialSelection: target,
      id: sendId, sendId, text: visible, ...(pasted && { pasted }), role: "user", kind: "text", at: Date.now(),
      ...(display?.from && { from: display.from }), ...(display?.comm && { comm: display.comm }),
      ...(display?.call && { call: { ...display.call, messageId: receipt.userMessageId } }),
      ...(replyToId && { replyToId }),
      parentId: fork?.parentId, waited: deliver === "after" || undefined,
    };
    const { delivery, runId } = receipt;
    const turn: Attempt = { startedAt, runId, requester, hidden: display?.hidden, turnId: sendId, provider: profile.driverKind,
      providerInstanceId: receipt.providerInstanceId,
      row, ids: new Set([sendId]), partial: "", waiting: false };
    const accepted = { key, body: delivery === "queued"
      ? { queued: true, threadId, queueId: sendId, actedAt: row.at }
      : { threadId, message: row } };
    receipts.set(sendId, accepted);
    unacknowledged.delete(sendId);
    if (delivery === "queued") {
      row.queueId = sendId;
      turn.parked = options.queueHeld?.(runId);
      queued.set(sendId, turn);
      announce();
    } else {
      // A steered receipt alone cannot distinguish an in-place steer from a new attempt.
      if (delivery === "steered" && active?.runId === runId) {
        row.trialContinuesStream = true;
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

  function retry(id: string, body: Body, requester?: string) {
    only(body, ["text", "expectedSelection"]);
    const expected = body.expectedSelection;
    if (options.editPrompts && expected === undefined && !active && !queued.size) {
      const prompt = messages.find(row => row.id === id && row.role === "user" && row.kind === "text" && !row.from);
      if (prompt) return dispatch({ threadId, sendId: randomUUID(), text: body.text }, requester, prompt);
    }
    if (active || queued.size || !latest || latest.id !== id || body.text !== latest.text
      || (expected !== undefined && (!expected || !sameModelSelection(choice(), expected as ModelSelection)))) {
      throw new Refusal(409, "The chat has changed");
    }
    if (expected !== undefined) selection(expected, available());
    return dispatch({ threadId, sendId: randomUUID(), text: latest.text }, requester, latest);
  }

  async function stop(id: string | undefined, body: Body, queuedOnly = false, requester?: string) {
    only(body, ["threadId", "requireSettled"]);
    if (body.threadId !== undefined && body.threadId !== threadId) throw new Refusal(409, "Wrong thread");
    if (queuedOnly && id && active?.ids.has(id)) return { cancelled: false, running: true };
    const turn = queuedOnly ? id && queued.get(id) : currentTurn();
    if (!turn || turn.row.id !== id || (queuedOnly && turn.runId === active?.runId)) {
      throw new Refusal(409, "The requested turn is no longer current");
    }
    // Hold events across the interrupt RPC. A rejection must still deliver a racing answer.
    const raced: RunEvent[] = [];
    stopping = raced;
    const returned: ReturnType<typeof queuedRow>[] = [];
    try {
      // A queued line may be picked up before our first delta. Never interrupt it by mistake.
      const cancelOnly = queued.has(id);
      const candidates = cancelOnly ? [turn] : [...queued.values()];
      const pending = candidates.map(item => ({ runId: item.runId, messageId: item.row.id }));
      const result = await runtime.stop({ threadId, runId: turn.runId, messageId: id, cancelOnly, pending }, requester);
      const confirmed = new Set(Array.isArray(result) ? result : []);
      if (cancelOnly && !confirmed.has(id)) throw new Refusal(409, "Queue cancellation not confirmed");
      for (const item of candidates) {
        if (!confirmed.has(item.row.id) || queued.get(item.row.id) !== item) continue;
        if (!queuedOnly && (!live?.connection || item.requester === requester)) returned.push(queuedRow(item));
        removeQueued(item);
      }
      if (active === turn) {
        // The interruption projection can carry a final delta before Stop returns.
        if (live?.connection) {
          for (const event of raced) {
            if (event.runId !== turn.runId || event.messageId !== id || event.attemptId !== turn.attemptId ||
                event.attemptOrdinal !== turn.ordinal) continue;
            if (event.type === "interrupted" || event.type === "done" || event.type === "error") break;
            if (event.type === "delta" && event.text) turn.partial += output ? output.push(event.text) : event.text;
          }
        }
        interrupt(turn);
      }
    } finally {
      stopping = undefined;
      for (const event of raced) onEvent(event);
    }
    return queuedOnly ? { cancelled: true, send: queuedRow(turn) } : { stopped: true, returned };
  }

  function patch(body: Body) {
    if (typeof body.readAt === "number") {
      only(body, ["readAt"]);
      readAt = Math.max(readAt, body.readAt);
    } else {
      only(body, ["modelSelection", "holdForSwitch"]);
      selected = selection(body.modelSelection, available());
      preferences?.pick(selected);
      announce();
    }
    return { bot: bot() };
  }

  const unregister = runtime.branch && registerBranches(root, bot, runtime.branch, options.replyKey);
  return {
    stop, patch, retry, replay, profiles, refreshQueue,
    worker(row: Message) {
      if (closed) return;
      const saved = messages.find(item => item.id === row.id);
      if (!saved) return append(row);
      if (!saved.helper || !row.helper || isDeepStrictEqual(saved.helper, row.helper)) return;
      saved.helper = row.helper;
      publish({ kind: "message.patch", threadId, message: saved });
      live?.onMessages?.(structuredClone(messages));
    },
    replaceHistory(rows: Message[]) {
      if (currentTurn()) throw new Refusal(409, "The chat has changed");
      messages = rows;
      latest = rows.findLast(row => row.role === "user");
    },
    peerReply(id: string, from: NonNullable<Message["from"]>, text: string) {
      if (!closed && text && !messages.some(row => row.id === id)) {
        append({ id, from, role: "bot", kind: "text", text: "@" + from.name + "\n\n" + text, at: Date.now() });
      }
    },
    card(row: Message) {
      if (closed) return;
      const index = messages.findIndex(item => item.id === row.id);
      if (index < 0) return append({ ...row, parentId: undefined });
      const prior = messages[index]!;
      if (prior.kind !== row.kind) return;
      const message = { ...row, parentId: prior.parentId };
      messages[index] = message;
      publish({ kind: "message.patch", threadId, message });
      live?.onMessages?.(structuredClone(messages));
    },
    launch(row: Message) {
      if (closed || row.role !== "bot" || !row.text || messages.some(item => item.id === row.id)) return;
      if (row.kind === "note" && row.workerSessionId) {
        const { id, at, text, workerSessionId, workerPermission, queuedReport } = row;
        const launch = messages.find(item => item.kind === "launch" &&
          /^Session: (.+)$/m.exec(item.text ?? "")?.[1] === workerSessionId);
        const reports = launch?.paneEvents ?? paneReports.get(workerSessionId) ?? [];
        if (reports.some(report => report.id === id)) return;
        reports.push({ id, at, role: "bot", kind: "note", text, workerSessionId, workerPermission, queuedReport });
        // The host can deliver a fast result before the launch receipt.
        if (!launch) {
          paneReports.set(workerSessionId, reports);
          return;
        }
        launch.paneEvents = reports;
        publish({ kind: "message.patch", threadId, message: launch });
        return live?.onMessages?.(structuredClone(messages));
      }
      if (row.kind !== "launch") return;
      const session = /^Session: (.+)$/m.exec(row.text)?.[1];
      if (!session || messages.some(item => item.kind === "launch" &&
          /^Session: (.+)$/m.exec(item.text ?? "")?.[1] === session)) return;
      append({ id: row.id, role: "bot", kind: "launch", at: row.at, text: row.text, paneEvents: paneReports.get(session) });
      paneReports.delete(session);
    },
    send(body: Body, requester?: string, display?: Parameters<typeof dispatch>[3]) {
      return dispatch(body, requester, undefined, display);
    },
    knows: (sendId: string) => receipts.has(sendId),
    get profile() { return profiles.find(item => item.instanceId === selected.instanceId)!; },
    snapshot(page?: string) {
      const pending = [...queued.values()].filter(item => !item.hidden && (!live?.connection || item.requester === page));
      return { bots: [bot()], groups: [], queued: { [threadId]: pending.map(queuedRow) } };
    },
    async close() {
      closed = true;
      unregister?.();
      await runtime.close();
    },
  };
}
