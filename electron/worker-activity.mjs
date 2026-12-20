import { open, lstat } from "node:fs/promises";
import path from "node:path";

// Only engine records can describe a helper wait. A spawned helper alone needn't block its parent.
function record(activity, row) {
  const at = Date.parse(row?.timestamp);
  if (!Number.isFinite(at) || at < activity.at) return;
  const { waits } = activity;
  const event = row.payload;
  if (activity.engine === "codex") {
    if (row.type === "event_msg") {
      if (event?.type === "task_started") waits.clear();
      else if (event?.type === "task_complete" || event?.type === "turn_aborted") {
        waits.clear();
        return setActivity(activity, "ended", at);
      } else if (event?.type !== "agent_message" && event?.type !== "user_message") return;
    } else if (row.type === "response_item" && event?.call_id) {
      if (event.type === "function_call") {
        if (["wait", "wait_agent"].includes(event.name)) waits.add(event.call_id);
      } else if (event.type === "function_call_output") waits.delete(event.call_id);
      else return;
    } else return;
  } else {
    if (row.isSidechain || row.sessionId !== activity.id || !["user", "assistant"].includes(row.type)) return;
    const content = row.message?.content;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Claude's transcript uses strings for prompts and arrays for tool results.
    if (typeof content === "string" && row.type === "user") waits.clear();
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "tool_use" && block.id && ["Agent", "Task"].includes(block.name) && !block.input?.run_in_background) waits.add(block.id);
        if (block?.type === "tool_result") waits.delete(block.tool_use_id);
      }
    } else return;
    if (row.message.stop_reason === "end_turn" && !waits.size) return setActivity(activity, "ended", at);
  }
  setActivity(activity, waits.size ? "helpers" : "working", at);
}

function setActivity(activity, state, at) {
  activity.at = at;
  activity.value = { state, at };
}

// Read just new, complete records. Bound catch-up after adoption and never send transcript content to the renderer.
const MAX_BYTES = 256 * 1024;
async function refresh(activity) {
  const info = await lstat(activity.file);
  if (!info.isFile() || info.size === activity.offset) return;
  const file = await open(activity.file, "r");
  try {
    if (info.size < activity.offset || info.size - activity.offset > MAX_BYTES) {
      activity.offset = Math.max(0, info.size - MAX_BYTES);
      activity.waits.clear();
      activity.value = undefined;
    }
    const buffer = Buffer.alloc(info.size - activity.offset);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, activity.offset);
    const end = buffer.lastIndexOf(10, bytesRead - 1);
    if (end < 0) return;
    activity.offset += end + 1;
    for (const line of buffer.toString("utf8", 0, end).split("\n")) {
      try { record(activity, JSON.parse(line)); } catch {}
    }
  } finally {
    await file.close();
  }
}

function observation(session) {
  const capture = session.workerSession;
  return capture.activity ??= { at: session.spawnedAt, waits: new Set(), offset: 0, engine: capture.run.engine };
}

export function workerActivity(session, hook) {
  const capture = session.workerSession;
  if (session.exitCode !== null) return;
  if (session.workerFinished) return { state: session.shellExecuting ? "working" : "ended", at: session.shellAt ?? session.spawnedAt };
  if (session.botPane && !session.shellExecuting && (session.typed === false || session.marked)) return { state: "waiting", at: session.spawnedAt };
  if (!capture) {
    if (session.botPane && session.engine === "claude") return { state: "working", at: session.spawnedAt, unavailable: true };
    return;
  }
  const activity = observation(session);
  const id = hook?.session_id ?? capture.run.nativeId;
  const file = hook ? hook.transcript_path : capture.run.transcriptPath;
  if (id && file && !/^[\\/]{2}/.test(file) && path.isAbsolute(file)) {
    const name = path.basename(file);
    if (activity.engine === "claude" ? name === id + ".jsonl" : name.endsWith("-" + id + ".jsonl")) {
      activity.file = file;
      activity.id = id;
    }
  }
  if (activity.file && !activity.reading) {
    activity.reading = refresh(activity).catch(() => {
      activity.value ??= { state: "working", at: activity.at };
    }).finally(() => {
      activity.reading = null;
      if (activity.value && !session.workerFinished && !session.retired && session.exitCode === null) session.shareActivity?.(activity.value);
    });
  }
  return activity.value ?? { state: "working", at: session.spawnedAt };
}

export function workerModelEvent(session, { source, started }) {
  if (source === "PermissionRequest") return;
  const activity = observation(session);
  if (started < activity.at) return;
  if (source !== "permission_prompt") activity.waits.clear();
  setActivity(activity, source === "permission_prompt" ? "waiting" : source === "PreModelRequest" ? "working" : "ended", started);
  session.shareActivity?.(activity.value);
}
