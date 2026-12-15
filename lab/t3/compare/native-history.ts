import { threadUrl } from "../inner/mount.ts";

type ReadHistory = (threadId: string, query: URLSearchParams) => Promise<unknown>;
const path = (id: string) => "/api/orchestration/threads/" + encodeURIComponent(id) + "/history";

export function nativeHistory(origin: string, authorization: () => { authorization: string }): ReadHistory {
  return async (threadId, query) => {
    threadUrl(origin, "local", threadId);
    const headers = { ...authorization(), "x-t3-orchestration-protocol": "2" };
    const response = await fetch(origin + path(threadId) + "?" + query, {
      headers, redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Trial history unavailable");
    return response.json();
  };
}

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const threadKeys = new Set(["threadId", "sourceThreadId", "senderThreadId", "targetThreadId",
  "parentThreadId", "rootThreadId", "childThreadId", "appThreadId"]);

// The socket and persona pass full replies after scoping, but bare payloads for sends.
export function checkThread(value: unknown, threadId: string) {
  if (record(value) && !("threadId" in value) && !("type" in value)) {
    if ("requestId" in value && (value._tag === "Chunk" && Array.isArray(value.values) ||
        value._tag === "Exit" && record(value.exit))) return;
    if (Array.isArray(value.items) && "snapshotSequence" in value && "hasMoreHistory" in value &&
        Object.keys(value).every(key => fields.has(key))) return;
  }
  checkRequest(value, threadId);
}

function checkRequest(value: unknown, threadId: string) {
  if (Array.isArray(value)) {
    for (const row of value) checkRequest(row, threadId);
  } else if (record(value)) {
    for (const [key, field] of Object.entries(value)) {
      if (threadKeys.has(key) && field != null && field !== threadId) throw new Error("Foreign thread reference");
      if (typeof field === "object" && field !== null) checkRequest(field, threadId);
    }
  }
}

// Tool results can describe other threads. Only a child link would open one from this page.
export function hideChildLinks(value: unknown, threadId: string): boolean {
  let changed = false;
  if (Array.isArray(value)) {
    for (const row of value) if (hideChildLinks(row, threadId)) changed = true;
  } else if (record(value)) {
    if (value.childThreadId != null && value.childThreadId !== threadId) {
      value.childThreadId = null;
      changed = true;
    }
    for (const field of Object.values(value)) {
      if (field && typeof field === "object" && hideChildLinks(field, threadId)) changed = true;
    }
  }
  return changed;
}

const flags = new Set(["dedupeBodies", "compactItemBodies", "compactIds", "deferWork", "deferTurns", "detach"]);
const fields = new Set(["snapshotSequence", "items", "nextCursor", "hasMoreHistory", "messages", "subagents",
  "deferredTurn", "detached", "hasEarlierUserMessage"]);
const cursorId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,4096}$/.test(id);

export function historyScope(threadId: string, read: ReadHistory) {
  // Only cursors issued on this context's thread can fetch another page.
  const cursors = new Map<string, string | undefined>();

  function remember(cursor: unknown, rows: unknown, anchor?: string) {
    if (cursor != null) {
      if (!cursorId(cursor)) throw new Error("Invalid history cursor");
      cursors.set(cursor, anchor);
    }
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const work = row.item?.deferredWork;
      if (work && cursorId(work.cursor) && typeof row.sourceItemId === "string") {
        cursors.set(work.cursor, row.sourceItemId);
      }
    }
  }

  async function page(url: URL) {
    if (url.pathname !== path(threadId) || url.hash) throw new Error("Unassigned history");
    const query = new URLSearchParams(url.search);
    const cursor = query.get("cursor");
    const entry = query.get("throughEntryId");
    if (!cursor || !cursors.has(cursor)) throw new Error("Unknown history cursor");
    const anchor = cursors.get(cursor);
    if (anchor === undefined ? query.has("view") : query.get("view") !== "work" || entry !== anchor) {
      throw new Error("Unexpected history view");
    }
    for (const [key, value] of query) {
      if (query.getAll(key).length !== 1 ||
          (key !== "cursor" && key !== "view" && !(flags.has(key) && value === "1") &&
           !(key === "throughEntryId" && /^[^\s\u0000-\u001f]{1,4096}$/.test(value)))) {
        throw new Error("Invalid history parameter");
      }
    }
    query.delete("compactIds");
    const data = await read(threadId, query);
    if (!record(data) || Object.keys(data).some(key => !fields.has(key)) || !Array.isArray(data.items) ||
        !Number.isSafeInteger(data.snapshotSequence) || Number(data.snapshotSequence) < 0 ||
        typeof data.hasMoreHistory !== "boolean" ||
        (data.hasMoreHistory ? !cursorId(data.nextCursor) || data.nextCursor === cursor : data.nextCursor !== null) ||
        data.items.some(row => row?.sourceThreadId !== threadId || row.item?.threadId !== threadId ||
          (row.threadId != null && row.threadId !== threadId))) {
      throw new Error("Invalid history page");
    }
    for (const rows of [data.messages, data.subagents]) {
      if (rows !== undefined && (!Array.isArray(rows) || rows.some(row => row?.threadId !== threadId ||
          (row.sourceThreadId != null && row.sourceThreadId !== threadId)))) {
        throw new Error("Invalid history records");
      }
    }
    hideChildLinks(data, threadId);
    remember(data.nextCursor, data.items, anchor);
    return data;
  }
  return { remember, page };
}
