import { createContext, useContext, useState } from "react";
import type { RuntimeEvent } from "../../../server/contracts.ts";
import { completedTool } from "../../../server/tool-activity.ts";
import type { Action, Message } from "../../../src/state/store-types.ts";

type Activity = { threadId?: string; tools: Message[]; requests: Message[]; sending?: string };
const empty: Activity = { tools: [], requests: [] };
export const ActivityContext = createContext(empty);

export function useActivity(threadId?: string) {
  const activity = useContext(ActivityContext);
  return threadId && activity.threadId === threadId ? activity : empty;
}

const present = (value?: string): value is string => typeof value === "string" && !!value.trim();

function progress(raw: RuntimeEvent["raw"]) {
  const data = raw?.payload;
  if (!data || typeof data !== "object") return;
  if (raw.source === "t3.todo_list" && "summary" in data && typeof data.summary === "string") return data.summary;
  if (raw.source === "t3.helper" && "state" in data && typeof data.state === "string") return data.state;
}

// Only the bridge's message rows can become the parent of a streaming reply.
export function activityFeed(show: (view: Activity) => void) {
  let turn: RuntimeEvent | undefined;
  const tools = new Map<string, Message>();
  const requests = new Map<string, Message>();
  const retired = new Set<string>();
  let sending: string | undefined;

  function publish() {
    show({ threadId: turn?.threadId, tools: [...tools.values()], requests: [...requests.values()], sending });
  }

  function reset() {
    turn = undefined;
    tools.clear();
    requests.clear();
    retired.clear();
    sending = undefined;
    show(empty);
  }

  function current(event: RuntimeEvent) {
    return turn && event.threadId === turn.threadId && event.turnId === turn.turnId &&
      event.provider === turn.provider && event.providerInstanceId === turn.providerInstanceId;
  }

  function start(event: RuntimeEvent) {
    if (current(event)) return;
    reset();
    if (present(event.threadId) && present(event.turnId) && present(event.provider) && present(event.providerInstanceId)) {
      turn = event;
    }
  }

  function observe(event: RuntimeEvent) {
    if (!current(event)) return;
    if (event.type === "turn.completed") return reset();
    const { itemId, requestId } = event;
    if (!present(itemId)) return;
    const at = Date.parse(event.createdAt);
    if (event.type === "request.opened") {
      if (event.requestType !== "permission" || !present(requestId) || !present(event.tool) || !present(event.summary) ||
          requests.has(requestId) || retired.has(requestId)) return;
      requests.set(requestId, { id: itemId, at, role: "bot", kind: "options",
        card: { requestId, tool: event.tool, title: event.tool, subtitle: event.summary, options: [] } });
    } else if (event.type === "request.resolved") {
      if (!present(requestId) || (requests.has(requestId) && requests.get(requestId)?.id !== itemId)) return;
      retired.add(requestId);
      if (!requests.delete(requestId)) return;
      if (requestId === sending) sending = undefined;
    } else if (event.type === "item.started" && event.itemType === "tool") {
      if (tools.has(itemId)) return;
      tools.set(itemId, { id: itemId, at, role: "bot", kind: "activity",
        tool: { name: event.title || "tool", verb: event.verb, summary: event.summary } });
    } else if (event.type === "item.updated" && event.itemType === "tool") {
      const row = tools.get(itemId);
      const summary = progress(event.raw);
      if (!row?.tool || row.tool.ok !== undefined || !summary || row.tool.summary === summary) return;
      tools.set(itemId, { ...row, tool: { ...row.tool, summary } });
    } else if (event.type === "item.completed" && event.itemType === "tool") {
      const row = tools.get(itemId);
      if (!row?.tool || row.tool.ok !== undefined) return;
      // A helper can finish without a result while its last update still says "working".
      const tool = completedTool({ ...row.tool, summary: undefined }, event);
      tools.set(itemId, { ...row, tool });
    } else return;
    publish();
  }

  function claim(action: Extract<Action, { type: "decideRequest" }>) {
    if (sending || !turn || turn.threadId !== action.threadId || action.alwaysAllow ||
        !present(action.requestId) || action.message !== undefined ||
        (action.behavior !== "allow" && action.behavior !== "deny") ||
        requests.keys().next().value !== action.requestId) return false;
    sending = action.requestId;
    publish();
    return true;
  }
  return { start, observe, reset, claim };
}

export function useActivityFeed() {
  const [view, show] = useState(empty);
  const [feed] = useState(() => activityFeed(show));
  return { view, feed };
}
