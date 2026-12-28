import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { open, lstat } from "node:fs/promises";
import path from "node:path";
import { codexPolicyRefusal } from "../shared/safety-refusal.mjs";

// Only engine records can describe a helper wait. A spawned helper alone needn't block its parent.
function record(activity, row) {
  const at = Date.parse(row?.timestamp);
  if (!Number.isFinite(at)) return;
  const { waits } = activity;
  const event = row.payload;
  const completion = activity.engine === "codex" && row.type === "event_msg" && event?.type === "task_complete";
  const sameStop = completion && activity.stop &&
    (event.turn_id && activity.stop.turn ? activity.stop.turn === event.turn_id : at >= activity.stop.after);
  if (at < activity.at && !sameStop) return;
  if (activity.engine === "codex") {
    if (row.type === "event_msg") {
      if (event?.type === "task_started") { activity.started = at; waits.clear(); }
      else if (event?.type === "task_complete" || event?.type === "turn_aborted") {
        waits.clear();
        if (completion && codexPolicyRefusal(event.error?.codex_error_info)) {
          setActivity(activity, "ended", Math.max(at, activity.at), "ChatGPT");
          activity.stop = { turn: event.turn_id, after: at };
          return;
        }
        if (at < activity.at) return;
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
    // Claude compacts an idle session by itself, which starts no turn.
    if (row.isCompactSummary) return;
    activity.failed = !!row.isApiErrorMessage;
    if (activity.engine === "claude" && row.type === "assistant" && row.message?.stop_reason === "refusal") {
      waits.clear();
      return setActivity(activity, "ended", at, "Claude");
    }
    // An API error ends the turn without end_turn. Before a report, another account may continue it.
    if (row.isApiErrorMessage && activity.reported) {
      waits.clear();
      return setActivity(activity, "ended", at);
    }
    const content = row.message?.content;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Claude's transcript uses strings for prompts and arrays for tool results.
    if (typeof content === "string" && row.type === "user") { activity.started = at; waits.clear(); }
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "tool_use" && block.id && ["Agent", "Task"].includes(block.name) && !block.input?.run_in_background) waits.add(block.id);
        if (block?.type === "tool_result") waits.delete(block.tool_use_id);
        if (row.type === "user" && block?.type === "text" && block.text?.startsWith("[Request interrupted by user")) {
          waits.clear();
          return setActivity(activity, "ended", at);
        }
        if (row.type === "user" && block?.type === "text") activity.started = at;
      }
    } else return;
    if (row.message.stop_reason === "end_turn" && !waits.size) return setActivity(activity, "ended", at);
  }
  setActivity(activity, waits.size ? "helpers" : "working", at);
}

function setActivity(activity, state, at, safetyRefusal) {
  activity.stop = undefined;
  if (state === "ended" && activity.started < activity.cardAt) state = "working";
  activity.recorded = true;
  activity.at = at;
  activity.value = { state, at, ...(safetyRefusal && { safetyRefusal }) };
}

// Read just new, complete records. Bound catch-up after adoption and never send transcript content to the renderer.
const MAX_BYTES = 256 * 1024;
async function refresh(activity) {
  const info = await lstat(activity.file);
  activity.unread = false;
  if (!info.isFile() || info.size === activity.offset) return;
  const file = await open(activity.file, "r");
  try {
    if (info.size < activity.offset || info.size - activity.offset > MAX_BYTES) {
      activity.offset = Math.max(0, info.size - MAX_BYTES);
      activity.waits.clear();
      // The rows passed over could say anything. Only an open permission question still stands.
      if (activity.value && activity.value.state !== "waiting") {
        activity.value = { state: "working", at: activity.at };
        activity.recorded = false;
      }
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
  activity.reported = session.doneReported;
  activity.cardAt = session.cardAt;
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
      activity.unread = true;
      activity.value ??= { state: "working", at: activity.at };
    }).finally(() => {
      activity.reading = null;
      if (activity.value && !session.workerFinished && !session.retired && session.exitCode === null) session.shareActivity?.({ ...activity.value, recorded: activity.recorded });
    });
  }
  return activity.value ?? { state: "working", at: session.spawnedAt };
}

/** The session's own record shows a turn begun and not over. One that can't be read, or that stopped on an API error, does not count; a permission question came from the helper itself and always does. */
export function turnOpen(session) {
  const activity = session.workerSession?.activity;
  if (activity?.value?.state === "waiting") return true;
  return !!activity?.recorded && !!activity.file && !activity.unread && !activity.failed && activity.value.state !== "ended";
}

/** Whether the AI wrote nothing after `value`. Asks the file itself, since the reads run behind it. */
export function activityUnchanged(session, value) {
  if (session.workerFinished) return true;
  const activity = session.workerSession?.activity;
  try {
    return activity.value === value && lstatSync(activity.file).size === activity.offset;
  } catch {
    return false;
  }
}

/** When the AI first called a tool since `since`: Infinity when it never did, NaN when that cannot be told. */
export async function firstToolCall(session, since) {
  let file;
  try {
    const { engine, file: transcript } = observation(session);
    file = openSync(transcript, "r");
    const buffer = Buffer.alloc(MAX_BYTES);
    let rest = "";
    for (;;) {
      const size = readSync(file, buffer);
      const lines = (rest + buffer.toString("utf8", 0, size)).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        if (!line.includes(engine === "codex" ? "_call" : "tool_use")) continue;
        const row = JSON.parse(line);
        const called = engine === "codex" ? row.type === "response_item" && row.payload?.type?.endsWith("_call")
          : Array.isArray(row.message?.content) && row.message.content.some((block) => block?.type === "tool_use");
        const at = Date.parse(row.timestamp);
        if (called && !(at < since)) return at;
      }
      if (size < MAX_BYTES) return Infinity;
      // A long record must not hold up the window.
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch {
    return NaN;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

export function workerModelEvent(session, { source, started, turn }) {
  if (source === "PermissionRequest") return;
  const activity = observation(session);
  if (started < activity.at) return;
  if (source !== "permission_prompt") activity.waits.clear();
  const stop = source === "Stop" && activity.engine === "codex";
  const after = activity.at;
  const refusal = stop && (!turn || !activity.stop?.turn || turn === activity.stop.turn) ? activity.value?.safetyRefusal : undefined;
  setActivity(activity, source === "permission_prompt" ? "waiting" : source === "PreModelRequest" ? "working" : "ended", started, refusal);
  if (stop) activity.stop = { turn, after };
  session.shareActivity?.({ ...activity.value, recorded: true });
}
