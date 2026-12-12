// Eval-only. Join timestamps in memory and publish durations and counts.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function jsonLines(path) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return text.split("\n").flatMap((line) => {
    try { return [JSON.parse(line.trim())]; }
    catch { return []; }
  });
}

export function claudeRequests(directory) {
  let files;
  try { files = readdirSync(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return files.filter((file) => file.endsWith(".jsonl")).flatMap((file) =>
    jsonLines(join(directory, file)).filter((row) => row?.type === "api-request")
      .map((row) => ({ session: row.sessionId, at: Date.parse(row.timestamp) })));
}

const NATIVE_CLOCK_TOLERANCE_MS = 1;

function elapsed(from, to, tolerance = 0) {
  return Number.isFinite(from) && Number.isFinite(to) && to >= from - tolerance
    ? Math.round(Math.max(0, to - from) * 100) / 100 : null;
}

export function firstReplyDurations(attempt, traces, requests, epochOffset) {
  const { arm, send, completed, receipt } = attempt;
  let { session, stdin, upstream, stdout } = attempt;
  if (arm === "WC" && attempt.turnId) {
    const matches = traces.filter((row) => row?.turnId === attempt.turnId && row.sendId === attempt.sendId);
    if (matches.length === 1) {
      const trace = matches[0];
      const origin = Number.isFinite(epochOffset) && Number.isFinite(trace.hrtimeStartMs)
        ? epochOffset + trace.hrtimeStartMs : trace.monotonicOrigin + trace.startMs;
      const mark = (name) => Number.isFinite(trace.marks?.[name]) ? origin + trace.marks[name] : null;
      session = trace.nativeSessionId ?? session;
      stdin = mark("claude_stdin_write");
      upstream = mark("claude_message_start");
      stdout = mark("claude_stdout_text");
    }
  }
  const candidates = session && Number.isFinite(stdin) ? requests.filter(({ at, session: id }) =>
    id === session && at >= stdin - NATIVE_CLOCK_TOLERANCE_MS &&
    at <= (upstream ?? completed ?? -Infinity) + NATIVE_CLOCK_TOLERANCE_MS) : [];
  const request = candidates.length === 1 ? candidates[0].at : null;
  const first = arm === "WC" ? receipt : stdout;
  const beforeRequest = elapsed(send, request, NATIVE_CLOCK_TOLERANCE_MS);
  return {
    sendToStdinMs: elapsed(send, stdin),
    stdinToRequestMs: elapsed(stdin, request, NATIVE_CLOCK_TOLERANCE_MS),
    requestToUpstreamMs: elapsed(request, upstream, NATIVE_CLOCK_TOLERANCE_MS),
    upstreamToStdoutMs: elapsed(upstream, stdout),
    stdoutToReceiptMs: arm === "WC" ? elapsed(stdout, receipt) : null,
    requestToFirstTextMs: elapsed(request, first, NATIVE_CLOCK_TOLERANCE_MS),
    sendToFirstTextMs: elapsed(send, first),
    requestToTextBudgetMs: beforeRequest === null ? null : 700 - beforeRequest,
    requestMatches: candidates.length,
  };
}
