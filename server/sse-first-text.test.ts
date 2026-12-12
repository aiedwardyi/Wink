import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { redactSecrets, StreamSecretMasker } from "../shared/redact.ts";

it("flushes each client's first masked text immediately, including under backpressure", () => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const clients = index.slice(index.indexOf("const sseClients ="), index.indexOf("/** Every frame is numbered"));
  const broadcaster = index.slice(index.indexOf("const sseDeltaMaskers ="), index.indexOf("// ── server-side event folding"));
  const source = ts.transpile(`${clients}\n${broadcaster}\n;({ sseClients, writeBroadcastFrame });`, { target: ts.ScriptTarget.ESNext });
  const replayBuffer: Array<{ frame: string }> = [];
  const sendNow = vi.fn();
  const { sseClients, writeBroadcastFrame } = runInNewContext(source, {
    redactSecrets, StreamSecretMasker, sendNow, replayBuffer, lastSeq: 0, REPLAY_MAX: 1000, STREAM_ID: "test", wants: () => true,
  });
  const writeOrder: Array<{ client: string; text: string }> = [];
  const client = (name: string, backpressured: boolean, replayedThrough = 0) => {
    const res = { write: vi.fn((frame: string) => {
      writeOrder.push({ client: name, text: frame });
      return !backpressured;
    }) };
    sseClients.add({ res, replayedThrough });
    return res;
  };
  const fast = client("fast", false);
  const slow = client("slow", true);
  const send = (event: object, turnId = "turn") => writeBroadcastFrame({ kind: "runtime", event: { threadId: "thread", turnId, ...event } });
  const delta = (data: string, streamKind = "assistant_text", turnId?: string) => send({ type: "content.delta", streamKind, delta: data }, turnId);
  delta("B");
  delta("Thinking.", "reasoning_text");
  expect(sendNow).not.toHaveBeenCalled();
  expect(replayBuffer[0].frame).toContain('"delta":""');
  sendNow.mockImplementation(() => {
    expect(writeOrder.at(-1)?.text).toContain('"delta":"Bright."');
  });
  delta("right.");
  expect(sendNow.mock.calls).toEqual([[fast], [slow]]);
  expect(replayBuffer[2].frame).toBe(writeOrder.at(-1)?.text);

  const resumed = client("resumed", false, 3);
  const live = client("new", false);
  sendNow.mockReset();
  delta(" More.");
  delta(" Still streaming.");
  expect(resumed.write).toHaveBeenCalledTimes(2);
  expect(sendNow.mock.calls).toEqual([[live]]);

  send({ type: "turn.completed" });
  sendNow.mockClear();
  delta("Next reply.", "assistant_text", "next-turn");
  expect(sendNow.mock.calls).toEqual([[fast], [slow], [resumed], [live]]);
});
