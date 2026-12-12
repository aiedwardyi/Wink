import { createHash } from "node:crypto";
import { z } from "zod";

// Internal to the scanner. The cache uses opaque membership keys so a copied
// turn still counts once if the CLI has already removed the original file.
export const keyOf = (id: string) => createHash("sha256").update(id).digest("base64url").slice(0, 22);
export const sessionKey = (id: string) => keyOf(id.toLowerCase());

// Strip everything except structural fields. Even the text blocks become
// presence flags before they reach the turn state machine.
function metadataSchema() {
  const str = z.string().nullish();
  const present = str.transform(value => Boolean(value?.trim())).optional();
  const flag = z.unknown().transform(Boolean).optional();
  const content = z.union([
    z.string().transform(text => ({ prompt: Boolean(text.trim()), text: false, tool: false })),
    z.array(z.object({ type: str, text: present })).transform(blocks => ({
      prompt: false, text: blocks.some(block => block.type === "text" && block.text),
      tool: blocks.some(block => block.type === "tool_result"),
    })),
  ]).nullish();
  return z.object({
    type: z.string(), timestamp: str, sessionId: str, entrypoint: str, agentId: str, isSidechain: flag,
    isMeta: flag, isCompactSummary: flag, isApiErrorMessage: flag, error: flag, forkedFrom: flag, parentSessionId: flag,
    message: z.object({ id: str, role: str, stop_reason: str, error: flag, content }).nullish(),
    payload: z.object({
      type: str, id: str, originator: str, source: z.string().catch("").optional(), forked_from_id: flag, parent_thread_id: flag,
      agent_nickname: flag, thread_id: str, turn_id: str, phase: str, last_agent_message: present,
      message: present.catch(false),
      item: z.object({ type: str, phase: str }).nullish(),
    }).nullish(),
  });
}

type RecordFields = z.output<ReturnType<typeof metadataSchema>>;
let schema: ReturnType<typeof metadataSchema> | undefined;
export function decode(bytes: Buffer): RecordFields | null {
  try {
    schema ??= metadataSchema();
    return schema.safeParse(JSON.parse(bytes.toString("utf8"))).data ?? null;
  } catch { return null; }
}

type Field = string | null | undefined;
const identifier = (value: Field): value is string => Boolean(value?.trim() && value.length <= 256);

export function dayOf(at: number) {
  const d = new Date(at);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

function completionTime(value: Field) {
  if (!value || !/^(?:19|20)\d\d-\d\d-\d\dT[0-2]\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const date = new Date(value.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
  return Date.parse(value);
}

export type Transcript = {
  session: string;
  header: number;
  headerEnd: number;
  veto: boolean;
  days: Record<string, string[]>;
  // Last closed turn. Replay an unfinished turn from here instead of saving its contents.
  offset: number;
  checkpoint: number;
  marker: string;
};

type Reader = (state: Transcript, complete: (id: string, time: Field) => void) => (row: RecordFields) => void;

function identify(state: Transcript, id: Field) {
  if (!identifier(id)) return false;
  const key = sessionKey(id);
  if (state.session && state.session !== key) state.veto = true;
  state.session ||= key;
  return true;
}

const claude: Reader = (state, complete) => {
  let prompted = false;
  const text = new Set<string>();
  return row => {
    if (row.isSidechain || row.agentId) return;
    if (row.type !== "user" && row.type !== "assistant") return;
    if (!identify(state, row.sessionId) || row.entrypoint !== "cli" || row.forkedFrom || row.parentSessionId) {
      state.veto = true;
      return;
    }
    if (row.isMeta || row.isCompactSummary) return;
    const message = row.message;
    if (!message) return;
    const hasText = message.content?.text;
    if (row.type === "user") {
      if (message.content?.tool) return;
      prompted = message.role === "user" && Boolean(message.content?.prompt || hasText);
      text.clear();
      return;
    }
    if (!prompted || message.role !== "assistant") return;
    if (row.isApiErrorMessage || row.error || message.error || !identifier(message.id)) {
      prompted = false;
      return;
    }
    if (hasText) text.add(message.id);
    if (message.stop_reason === "end_turn" && text.has(message.id)) complete(message.id, row.timestamp);
    if (message.stop_reason && message.stop_reason !== "tool_use") prompted = false;
  };
};

const codex: Reader = (state, complete) => {
  let turn: string | undefined;
  let final = false;
  return row => {
    const p = row.payload;
    if (!p) return;
    if (row.type === "session_meta") {
      if (!identify(state, p.id) || p.originator === "openmausbot" || !p.originator?.trim() ||
        !["cli", "exec", "vscode"].includes(p.source ?? "") || p.forked_from_id || p.parent_thread_id || p.agent_nickname) state.veto = true;
      turn = undefined;
      return;
    }
    if (row.type !== "event_msg" || !state.session) return;
    if (p.thread_id && sessionKey(p.thread_id) !== state.session) {
      turn = undefined;
      return;
    }
    if (p.type === "task_started") {
      turn = identifier(p.turn_id) ? p.turn_id : undefined;
      final = false;
      return;
    }
    if (p.type === "turn_aborted" || p.type === "task_aborted" || p.type === "error") {
      turn = undefined;
      return;
    }
    if (!turn || p.turn_id !== turn) return;
    if (p.type === "item_completed") {
      const item = p.item;
      if (item?.type === "AgentMessage" && item.phase === "final_answer") final = true;
    } else if (p.type === "agent_message" && p.phase === "final_answer" && p.message) {
      final = true;
    } else if (p.type === "task_complete") {
      if (final && p.last_agent_message) complete(turn, row.timestamp);
      turn = undefined;
    }
  };
};

// Add a discovery rule and reader together only for formats with dated final replies.
const readers = { claudeAgent: claude, codex };
export type Engine = keyof typeof readers;

export function parser(engine: Engine, state: Transcript, cutoff: number) {
  let start = 0;
  let end = 0;
  const complete = (id: string, time: Field) => {
    const at = completionTime(time);
    if (!Number.isFinite(at)) return;
    const key = keyOf(engine + ":" + id);
    state.offset = end;
    state.checkpoint = start;
    state.marker = keyOf(key + at);
    if (at < cutoff) (state.days[dayOf(at)] ??= []).push(key);
  };
  let accept = readers[engine](state, complete);
  return (row: RecordFields | null, from: number, to: number) => {
    start = from;
    end = to;
    if (!row) {
      accept = readers[engine](state, complete); // never bridge a corrupt or oversized line
      return;
    }
    accept(row);
    if (state.session && !state.headerEnd) {
      state.header = from;
      state.headerEnd = to;
    }
  };
}

export function checkpointMatches(state: Transcript, engine: Engine, row: RecordFields) {
  const id = engine === "claudeAgent" ? row.message?.id : row.payload?.turn_id;
  const closed = engine === "claudeAgent" ? row.message?.stop_reason === "end_turn" && row.entrypoint === "cli"
    : row.payload?.type === "task_complete";
  return closed && identifier(id) && state.marker === keyOf(keyOf(engine + ":" + id) + completionTime(row.timestamp));
}

export function sameSession(state: Transcript, engine: Engine, row: RecordFields) {
  const probe = { ...state, session: "", veto: false };
  readers[engine](probe, () => {})(row);
  return !probe.veto && probe.session === state.session;
}
