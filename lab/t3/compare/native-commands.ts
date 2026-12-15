import { instance, offered, type ChatOptions } from "../chat/chat.ts";
import type { InstanceInfo, ModelSelection } from "../../../src/state/store-types.ts";

const reads = new Set([
  "server.getConfig", "server.getSettings", "subscribeServerConfig", "subscribeServerLifecycle",
  "server.getProviderRuntimeModeLimits", "orchestration.subscribeShell", "orchestration.getOlderSettledThreads",
  "orchestration.getArchivedShellSnapshot",
]);
const threadReads = new Set([
  "orchestration.subscribeThread", "orchestration.getThreadProjection",
  "orchestration.getThreadFamily", "orchestration.getTurnItem", "orchestration.subscribePromptSuggestion",
]);

type Live = { instances: InstanceInfo[]; selection: ModelSelection };
type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const valid = (value: unknown): value is string => typeof value === "string" && !!value && value === value.trim();
const only = (row: Row, ...keys: string[]) => Object.keys(row).every(key => keys.includes(key));

export function nativeProfiles(options: ChatOptions & { live?: Live }, injected: boolean) {
  if (!("live" in options)) return;
  const live = options.live;
  if (!injected || !live || !Array.isArray(live.instances) || !live.selection) {
    throw new Error("Live chat needs a runtime and model catalog");
  }
  const { instanceId, model, effort } = live.selection;
  if (!supports(live.instances, instanceId, model, effort)) throw new Error("Invalid initial live selection");
  return live.instances;
}

function supports(profiles: InstanceInfo[], instanceId: unknown, model: unknown, effort?: unknown, optionId?: string) {
  const matches = profiles.filter(profile => profile.instanceId === instanceId);
  const [profile] = matches;
  return valid(instanceId) && valid(model) && matches.length === 1 && profile.snapshot.state === "available" &&
    profile.models.options.some(option => option.id === model) &&
    profile.snapshot.authenticated !== false && (effort === undefined || offered(profile, model, effort, optionId));
}

const efforts = new Set(["reasoningEffort", "effort", "reasoning", "variant", "reasoning_effort",
  "thinking_level", "thought_level"]);

function selection(input: unknown, profiles?: InstanceInfo[]) {
  if (!record(input) || !only(input, "instanceId", "model", "options")) return false;
  const { instanceId, model, options = [] } = input;
  if (!Array.isArray(options) && !record(options)) return false;
  const entries = Array.isArray(options) ? options : Object.entries(options).map(([id, value]) => ({ id, value }));
  let effort: string | undefined, optionId: string | undefined;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!record(entry) || !only(entry, "id", "value") || !valid(entry.id) || seen.has(entry.id)) return false;
    seen.add(entry.id);
    if (profiles && ((entry.id === "fastMode" && entry.value === false) ||
        (entry.id === "serviceTier" && entry.value === "default"))) continue;
    if (effort !== undefined || !valid(entry.value) ||
        !(profiles ? efforts.has(entry.id) : entry.id === "reasoningEffort")) return false;
    effort = entry.value;
    optionId = entry.id;
  }
  if (profiles) return supports(profiles, instanceId, model, effort, optionId);
  return supports([instance], instanceId, model) && (effort === undefined || effort === "medium");
}

// What the user quoted into their own message. Pictures and files stay with the caller, which knows this chat's uploads.
const quotes = new Set(["terminal", "preview-annotation", "review-comment"]);

function quoted(context: unknown) {
  return context === undefined || (record(context) && only(context, "version", "records") && context.version === 1 &&
    Array.isArray(context.records) && context.records.every(row => record(row) && valid(row.contextId) &&
      typeof row.kind === "string" && quotes.has(row.kind) && row.attachmentId === undefined));
}

function command(payload: Row, threadId: string, profiles?: InstanceInfo[]) {
  const keys = (...extra: string[]) => only(payload, "type", "threadId", "commandId", ...extra);
  const prefix = "run:thread:" + encodeURIComponent(threadId) + ":ordinal:";
  const run = (id: unknown) => typeof id === "string" && id.startsWith(prefix) &&
    /^[1-9]\d*$/.test(id.slice(prefix.length));
  const noFiles = Array.isArray(payload.attachments) && payload.attachments.length === 0;
  const model = () => payload.modelSelection === undefined || selection(payload.modelSelection, profiles);
  if (payload.type === "run.interrupt") {
    return keys("runId", "holdQueue") && run(payload.runId) &&
      (payload.commandId === undefined || valid(payload.commandId)) &&
      (payload.holdQueue === undefined || payload.holdQueue === true);
  }
  if (!valid(payload.commandId)) return false;
  switch (payload.type) {
    case "thread.visit":
      return keys("visitedAt", "opened", "searchQuery");
    case "thread.model-selection.set":
    case "provider.switch":
      return (payload.type !== "provider.switch" || !!profiles) &&
        keys("modelSelection") && selection(payload.modelSelection, profiles);
    case "thread.stop":
    case "queue.resume":
      return keys();
    case "queued-run.start":
    case "queued-run.cancel":
    case "prepared-run.retry":
      return keys("runId") && run(payload.runId);
    case "queued-message.promote-to-steer":
      return keys("queuedRunId", "targetRunId") && run(payload.queuedRunId) && run(payload.targetRunId) &&
        payload.queuedRunId !== payload.targetRunId;
    case "queued-run.reorder":
      return keys("runId", "beforeRunId") && run(payload.runId) &&
        (payload.beforeRunId === null || run(payload.beforeRunId));
    case "queued-run.edit": {
      return keys("runId", "text", "attachments", "modelSelection", "context") && quoted(payload.context) && run(payload.runId) &&
        typeof payload.text === "string" && (payload.attachments === undefined || noFiles) && model();
    }
    case "message.dispatch": {
      const mode = payload.dispatchMode;
      if (!keys("messageId", "text", "attachments", "modelSelection", "createdBy", "creationSource",
        "deliveryIntent", "dispatchMode", "explicitQueue", "titleSeed", "manualContinuationOfRunId", "context") || !quoted(payload.context) ||
        !valid(payload.messageId) || typeof payload.text !== "string" || !noFiles || !model() || !record(mode) ||
        (payload.createdBy !== undefined && payload.createdBy !== "user") ||
        (payload.creationSource !== undefined && payload.creationSource !== "web") ||
        (payload.explicitQueue !== undefined && payload.explicitQueue !== true) ||
        (payload.deliveryIntent !== undefined && payload.deliveryIntent !== "auto" &&
          payload.deliveryIntent !== "steer" && payload.deliveryIntent !== "restart")) {
        return false;
      }
      if (payload.manualContinuationOfRunId !== undefined &&
          (mode.type !== "start_immediately" || !run(payload.manualContinuationOfRunId))) return false;
      if (mode.type === "steer_active" || mode.type === "restart_active") {
        return only(mode, "type", "targetRunId") && run(mode.targetRunId);
      }
      return only(mode, "type") && (mode.type === "start_immediately" || mode.type === "queue_after_active");
    }
    default:
      return false;
  }
}

export function permits(data: string | Buffer, threadId: string, audit: (name: string) => void, profiles?: InstanceInfo[]) {
  try {
    const packet = JSON.parse(data.toString());
    if (["Ack", "Interrupt", "Ping", "Eof"].includes(packet._tag)) return true;
    if (packet._tag !== "Request") return false;
    const { tag, payload } = packet;
    const name = tag === "orchestration.dispatchCommand" ? payload.type : tag;
    if (typeof name === "string" && /^[a-zA-Z.-]{1,70}$/.test(name)) audit(name);
    if (reads.has(tag)) return true;
    if (!record(payload) || payload.threadId !== threadId) return false;
    if (tag === "orchestration.subscribeCommandOutput") {
      return only(payload, "threadId", "itemId") && valid(payload.itemId) && !payload.itemId.includes("\0");
    }
    if (threadReads.has(tag)) return true;
    return tag === "orchestration.dispatchCommand" && command(payload, threadId, profiles);
  } catch {
    return false;
  }
}
