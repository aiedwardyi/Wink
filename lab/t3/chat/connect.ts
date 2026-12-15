import { createHash } from "node:crypto";
import type { Message, ModelSelection } from "../../../src/state/store-types.ts";
import { connectActivities } from "../live/connect-activities.mjs";
import { contextMessage, createContext } from "../live/context.mjs";
import { createDrafts } from "../live/drafts.mjs";
import { type catalog, selectModel } from "../live/models.mjs";
import type { BridgeOptions } from "./bridge.ts";
import { botId as trialBot, Refusal, threadId as trialThread, type OpenT3, type RunEvent, type Send } from "./chat.ts";

type Identity = { ownerId: string; actorId: string };
type Access = Identity & { botId: string; threadId: string };
type Scope = {
  threadId: string; projectId: string; t3ThreadId: string; messageId: string; t3MessageId: string;
  runId: string; attemptId: string; attemptOrdinal: number;
};
type Activity = Scope & { botId: string; turnId: string; requesterId: string; provider: string; providerInstanceId: string };
type Projection = {
  run: { id: string; threadId: string; rootNodeId: string; userMessageId: string; activeAttemptId: string;
    providerInstanceId: string; status: string };
  attempt: { id: string; runId: string; rootNodeId: string; attemptOrdinal: number; providerInstanceId: string; status: string };
  items: Record<string, unknown>[];
};
type Permission = {
  type: "runtime-request.respond"; commandId: string; threadId: string; requestId: string;
  decision?: "accept" | "decline"; answers?: Record<string, string>;
};
type Runtime = Awaited<ReturnType<OpenT3>> & {
  scope: (thread: string, run?: string) => Partial<Scope> | undefined;
};
type Hooks = {
  prepare: (input: Send) => Promise<{ text: string }>;
  onProjection: (snapshot: Projection, scope: Scope) => void;
};
type Helper = (row: Readonly<Record<string, unknown>>, scope: Readonly<Activity>) => unknown;
type Dependency<T> = (scope: Readonly<Access>) => T | Promise<T>;
export type ConnectionOptions = {
  preferences?: { instances: () => ReturnType<typeof catalog>; selection: () => ModelSelection; pick: (value: ModelSelection) => void };
  route?: (input: Send) => string;
  usageLimit?: (engine: string, message: string) => RunEvent["usageLimit"];
  identity?: { botId: string; threadId: string };
  prepareProvider?: (instructions: string, text: string, replyToId?: string, internal?: boolean) => Promise<{ text: string }>;
  root: string;
  draftParent?: string;
  instances: ReturnType<typeof catalog>;
  selection: ModelSelection;
  session: Identity & { sessionId: string };
  clientIdForPage: (page: string) => string | undefined;
  loadBot: Dependency<{ id: string; ownerId: string; name: string; title?: string; description?: string }>;
  loadMemory: Dependency<(Access & { text: string })[]>;
  loadMembership: Dependency<Access & { allowed: boolean }>;
  command: (payload: Permission, scope: Readonly<Activity>) => Promise<number>;
  helpers?: { publish?: Helper; onResult?: Helper };
  openRuntime: (input: Parameters<OpenT3>[0] & { browser: boolean; live: Hooks }) => Promise<Runtime>;
  history?: Message[];
  onMessages?: (rows: Message[]) => void;
};

const id = (value: unknown): value is string => typeof value === "string" && /^[\w.-]{1,128}$/.test(value);
const present = (value: string) => typeof value === "string" && !!value.trim();
// Native run IDs contain colons and can exceed the draft store's ID limit.
const draftKey = (runId: string) => createHash("sha256").update(runId).digest("hex");

function matches({ run, attempt, items }: Projection, scope: Scope, input: Send) {
  return run?.id === scope.runId && run.threadId === scope.t3ThreadId && present(run.rootNodeId) &&
    run.providerInstanceId === input.engine && attempt?.providerInstanceId === input.engine &&
    run.activeAttemptId === scope.attemptId && attempt.id === scope.attemptId && present(attempt.id) &&
    attempt.attemptOrdinal === scope.attemptOrdinal && Number.isSafeInteger(scope.attemptOrdinal) &&
    scope.attemptOrdinal > 0 && attempt.runId === run.id && attempt.rootNodeId === run.rootNodeId &&
    attempt.status !== "superseded" && Array.isArray(items) && present(scope.t3MessageId) &&
    (run.userMessageId === scope.t3MessageId || (input.mode === "steer" && items.some(item =>
      item.type === "user_message" && item.messageId === scope.t3MessageId && item.inputIntent === "steer" &&
      item.runId === run.id && item.threadId === run.threadId && item.rootNodeId === run.rootNodeId)));
}

export function createConnection(options: ConnectionOptions) {
  const { botId, threadId } = options.identity ?? { botId: trialBot, threadId: trialThread };
  const { root, instances, session, clientIdForPage, loadBot, loadMemory, loadMembership, command, helpers } = options;
  const { ownerId, actorId, sessionId } = session;
  if (!id(sessionId) || !present(ownerId) || actorId !== ownerId ||
      ![clientIdForPage, loadBot, loadMemory, loadMembership, command, options.openRuntime].every(fn => typeof fn === "function")) {
    throw new TypeError("Invalid chat dependencies");
  }
  const selection = options.preferences ? options.selection : selectModel(instances, options.selection);
  const access = Object.freeze({ botId, threadId, ownerId, actorId });
  const context = createContext({ loadBot, loadMemory, loadMembership });
  const pages = new Map<string, string>();
  const drafts = createDrafts({ root, parent: options.draftParent });
  const queued = new Map<string, { page: string; clientId: string; runId: string; text: string; internal?: boolean }>();
  const sends = new Map<string, { page: string; input: Send; provider: string; prepared: boolean; scope?: Scope; root?: string; answerMessageId?: string;
    blocked?: number }>();
  let runtime: Runtime | undefined;
  let opened = false;
  let closing: Promise<void> | undefined;

  function authorized(page: string) {
    if (closing || !id(page)) return false;
    const client = clientIdForPage(page);
    if (!id(client) || (pages.has(page) && pages.get(page) !== client)) return false;
    pages.set(page, client);
    return true;
  }
  function owner(page?: string) {
    if (!page || !authorized(page)) throw new Refusal(403, "Unassigned trial page");
    return { sessionId, clientId: pages.get(page)!, threadId };
  }

  const activities = connectActivities({
    helpers,
    command(payload: Permission, scope: Activity) {
      const current = runtime?.scope(threadId, scope.runId);
      const send = current?.messageId && sends.get(current.messageId);
      if (!send || send.blocked !== undefined || send.page !== scope.requesterId || current?.threadId !== threadId ||
          !authorized(scope.requesterId) || current?.attemptId !== scope.attemptId ||
          current.attemptOrdinal !== scope.attemptOrdinal || current.t3ThreadId !== payload.threadId ||
          current.projectId !== scope.projectId || current.runId !== scope.runId) throw new Refusal(409, "Expired approval");
      return command(payload, scope);
    },
  });

  function pickedUp(sendId: string) {
    const item = queued.get(sendId);
    if (!item) return;
    if (!item.internal) drafts.register({ sessionId, clientId: item.clientId, threadId },
      { sendId, text: item.text, replyToId: sends.get(sendId)?.input.replyToId, runId: draftKey(item.runId), delivery: "delivered" });
    queued.delete(sendId);
  }

  const picker = (rows: ReturnType<typeof catalog>) => rows.flatMap(row => row ? [{
    ...row, models: { ...row.models, options: [...row.models.options] },
  }] : []);
  const preferences = options.preferences;
  const chatOptions: BridgeOptions = {
    identity: options.identity,
    live: {
      instances: picker(instances), selection,
      preferences: preferences && { ...preferences, instances: () => picker(preferences.instances()) },
      history: options.history, onMessages: options.onMessages,
      connection: { finish: activities.finish, replay: activities.replay, pickedUp },
    },
    handlers: {
      authorized,
      cancelPending: activities.close,
      async respond(page, decision) {
        owner(page);
        const grant = await loadMembership(access);
        if (grant?.allowed !== true || grant.ownerId !== ownerId || grant.actorId !== actorId ||
            grant.threadId !== threadId || grant.botId !== botId || "groupId" in grant) throw new Refusal(403, "Access denied");
        const status = await activities.respond(page, decision);
        if (status === "unavailable") throw new Refusal(409, "Approval unavailable");
        return { status };
      },
      async recover(page) {
        return { drafts: drafts.recover(owner(page)).map(({ id, sendId, text, replyToId }) =>
          ({ id, sendId, text, ...(replyToId && { replyToId }) })) };
      },
      async acknowledge(page, ids) {
        if (!ids.every(id)) throw new Refusal(400, "Invalid draft ID");
        return { acknowledged: drafts.acknowledge(owner(page), ids) };
      },
    },
  };

  async function shutdown() {
    try {
      activities.close();
      await runtime?.close();
    } finally {
      drafts.close();
      queued.clear();
      sends.clear();
      pages.clear();
    }
  }
  const close = () => closing ??= shutdown();

  async function openRuntime({ root, browser = false, onEvent }: Parameters<OpenT3>[0] & { browser?: boolean }) {
    if (opened || closing) throw new Error("Chat connection already used");
    opened = true;

    async function prepare(input: Send) {
      const send = sends.get(input.messageId);
      if (!send || input.threadId !== threadId || input.text !== send.input.text) throw new Refusal(403, "Unknown send");
      owner(send.page);
      const prepared = await context({ ...access, groupId: undefined, text: input.text });
      owner(send.page);
      send.prepared = true;
      if (options.prepareProvider) return options.prepareProvider(prepared.instructions, prepared.text, send.input.replyToId, send.input.internal);
      return { text: contextMessage(prepared) };
    }

    function onProjection(snapshot: Projection, scope: Scope) {
      const send = sends.get(scope.messageId);
      if (closing || !send?.prepared || scope.threadId !== threadId) return;
      const prior = send.scope;
      if (prior && prior.attemptOrdinal > scope.attemptOrdinal) return;
      if (send.blocked !== undefined && scope.attemptOrdinal <= send.blocked) return;
      const route = runtime?.scope(threadId);
      const changedRun = prior && (prior.runId !== scope.runId || prior.t3MessageId !== scope.t3MessageId);
      const changedAttempt = prior && prior.attemptOrdinal === scope.attemptOrdinal &&
        (prior.attemptId !== scope.attemptId || send.root !== snapshot.run?.rootNodeId);
      if (changedRun || changedAttempt || !authorized(send.page) || !route ||
          route.threadId !== threadId || !present(scope.t3ThreadId) ||
          route.t3ThreadId !== scope.t3ThreadId || !present(scope.projectId) || route.projectId !== scope.projectId ||
          !matches(snapshot, scope, send.input)) {
        // The runtime's following text delta contains no provider or root identity.
        send.blocked = scope.attemptOrdinal;
        return;
      }
      send.blocked = undefined;
      send.root = snapshot.run.rootNodeId;
      send.scope = scope;
      if (send.input.spoken) {
        const answer = snapshot.items.findLast(item => item.type === "assistant_message");
        send.answerMessageId = typeof answer?.messageId === "string" ? answer.messageId : undefined;
      }
      const provider = send.provider;
      onEvent({ ...scope, type: "projection", project(turnId, publish) {
        activities.observe(snapshot, Object.freeze({ ...scope, turnId, botId, requesterId: send.page,
          provider, providerInstanceId: send.input.engine }), publish);
      } });
    }

    function receive(event: RunEvent) {
      const send = sends.get(event.messageId);
      if (closing || !send?.prepared || event.threadId !== threadId || event.type === "projection" ||
          send.blocked !== undefined) return;
      const scope = send.scope;
      if (event.attemptId || scope) {
        if (!scope || scope.runId !== event.runId || scope.attemptId !== event.attemptId ||
            scope.attemptOrdinal !== event.attemptOrdinal) return;
      } else if (event.type !== "interrupted" && event.type !== "error") return;
      if (event.type === "error" && event.text && options.usageLimit) {
        event = { ...event, usageLimit: options.usageLimit(send.input.engine, event.text) };
      }
      onEvent(event.type === "done" && send.answerMessageId ? { ...event, answerMessageId: send.answerMessageId } : event);
    }

    try {
      const host = await options.openRuntime({ root, browser, onEvent: receive, live: { prepare, onProjection } });
      if (closing) {
        await host.close();
        throw new Error("Chat connection closed");
      }
      runtime = host;
      if (typeof host.scope !== "function") throw new Error("Expected a live T3 runtime");
      const send: Runtime["send"] = async (input, page) => {
        const { clientId } = owner(page);
        if (input.threadId !== threadId) throw new Refusal(403, "Unexpected thread");
        const catalog = options.preferences?.instances() ?? instances;
        selectModel(catalog, { instanceId: input.engine, model: input.model, effort: input.effort });
        const provider = catalog.find(row => row?.instanceId === input.engine)!.driverKind;
        if (options.route) input = { ...input, engine: options.route(input) };
        sends.set(input.messageId, { page: page!, input, prepared: false, provider });
        const receipt = await host.send(input, page);
        if (receipt.delivery === "queued") {
          const { messageId: sendId, text } = input;
          if (!input.internal) drafts.register({ sessionId, clientId, threadId },
            { sendId, text, replyToId: input.replyToId, runId: draftKey(receipt.runId), delivery: "queued" });
          queued.set(sendId, { page: page!, clientId, runId: receipt.runId, text, internal: input.internal });
        }
        return options.route ? { ...receipt, providerInstanceId: input.engine,
          ...(input.spoken && { userMessageId: host.scope(threadId, receipt.runId)?.t3MessageId }) } : receipt;
      };
      const stop: Runtime["stop"] = async (target, page) => {
        owner(page);
        if (target.cancelOnly && queued.get(target.messageId)?.page !== page) throw new Refusal(403, "Not your draft");
        const result = await host.stop(target);
        const confirmed = new Set(Array.isArray(result) ? result : []);
        const cancelled: string[] = [];
        for (const { messageId, runId } of target.pending) {
          const item = queued.get(messageId);
          if (!item || item.runId !== runId || !confirmed.has(messageId)) continue;
          if (!item.internal) drafts.confirmCancelled({ sessionId, clientId: item.clientId, threadId },
            [{ sendId: messageId, runId: draftKey(runId) }]);
          queued.delete(messageId);
          cancelled.push(messageId);
        }
        return cancelled;
      };
      return { ...host, send, stop, close };
    } catch (error) {
      await close();
      throw error;
    }
  }
  return { openRuntime, chatOptions, close };
}
