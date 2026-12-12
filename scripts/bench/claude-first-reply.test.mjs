import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeRequests, firstReplyDurations, jsonLines } from "./claude-first-reply.mjs";

describe("Claude first-reply timings", () => {
  const trace = {
    sendId: "send", turnId: "turn", nativeSessionId: "session", monotonicOrigin: 10_000, startMs: 2,
    marks: { claude_stdin_write: 3, claude_message_start: 38, claude_stdout_text: 48 },
  };
  const requests = [{ session: "session", at: 10_020 }, { session: "another", at: 10_021 }];

  it("joins the acknowledged Wink turn to its native request and runner receipt", () => {
    const attempt = { arm: "WC", send: 10_000, sendId: "send", turnId: "turn", receipt: 10_052 };
    const unrelated = { ...trace, sendId: "previous-send" };
    expect(firstReplyDurations(attempt, [unrelated, trace], requests)).toEqual({
      sendToStdinMs: 5, stdinToRequestMs: 15, requestToUpstreamMs: 20, upstreamToStdoutMs: 10,
      stdoutToReceiptMs: 2, sendToFirstTextMs: 52, requestToFirstTextMs: 32, requestToTextBudgetMs: 680, requestMatches: 1,
    });
    expect(firstReplyDurations(attempt, [unrelated], requests)).toMatchObject({
      sendToStdinMs: null, sendToFirstTextMs: 52, requestToFirstTextMs: null, requestMatches: 0,
    });
  });

  it("preserves available plain-CLI stages when multiple requests could match", () => {
    const attempt = { arm: "PC", send: 10_000, stdin: 10_001, upstream: 10_040, stdout: 10_050, session: "session" };
    expect(firstReplyDurations(attempt, [], requests)).toMatchObject({
      requestToFirstTextMs: 30, stdoutToReceiptMs: null, requestMatches: 1,
    });
    expect(firstReplyDurations(attempt, [], [...requests, { session: "session", at: 10_030 }])).toMatchObject({
      sendToStdinMs: 1, upstreamToStdoutMs: 10, requestToUpstreamMs: null, requestToTextBudgetMs: null, requestMatches: 2,
    });
  });

  it("uses the shared monotonic clock for short delivery intervals", () => {
    const attempt = { arm: "WC", send: 10_000, sendId: "send", turnId: "turn", receipt: 10_050.25 };
    const skewed = { ...trace, monotonicOrigin: 10_003, hrtimeStartMs: 202 };
    expect(firstReplyDurations(attempt, [skewed], requests, 9_800)).toMatchObject({
      stdoutToReceiptMs: 0.25, requestToFirstTextMs: 30.25, requestMatches: 1,
    });
  });

  it("joins a request whose wall timestamp rounds past the first upstream event", () => {
    const attempt = { arm: "PC", send: 10_000, stdin: 10_001, upstream: 10_019.75, stdout: 10_019.9, session: "session" };
    expect(firstReplyDurations(attempt, [], requests)).toMatchObject({
      requestMatches: 1, requestToUpstreamMs: 0, requestToFirstTextMs: 0, upstreamToStdoutMs: 0.15,
    });
    expect(firstReplyDurations(attempt, [], [{ session: "session", at: 10_022 }])).toMatchObject({ requestMatches: 0 });
  });
});

describe("Claude native request logs", () => {
  it("reads api requests from session logs and skips broken lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "first-reply-"));
    try {
      writeFileSync(join(dir, "a.jsonl"), [
        JSON.stringify({ type: "api-request", sessionId: "s1", timestamp: "2026-12-12T00:00:00.000Z" }),
        "{not json",
        JSON.stringify({ type: "assistant", sessionId: "s1", timestamp: "2026-12-12T00:00:01.000Z" }),
      ].join("\n"));
      writeFileSync(join(dir, "notes.txt"), "ignored");
      expect(jsonLines(join(dir, "a.jsonl"))).toHaveLength(2);
      expect(jsonLines(join(dir, "missing.jsonl"))).toEqual([]);
      expect(claudeRequests(dir)).toEqual([{ session: "s1", at: Date.parse("2026-12-12T00:00:00.000Z") }]);
      expect(claudeRequests(join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
