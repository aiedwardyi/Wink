import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";

import { flushEndedMaskers, redactSecrets, StreamSecretMasker } from "../shared/redact.ts";

const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const between = (start: string, end: string) => {
  const from = index.indexOf(start);
  const to = index.indexOf(end, from);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return index.slice(from, to);
};

type Heard = { seq: number; bytes: number; type: string; threadId?: string; streamKind?: string; delta?: string };

const read = (raw: string): Heard => {
  const [id, data] = raw.trimEnd().split("\ndata: ");
  const frame = JSON.parse(data!);
  return {
    seq: Number(id!.slice(id!.lastIndexOf(":") + 1)), bytes: Buffer.byteLength(raw), type: frame.event?.type ?? frame.kind,
    threadId: frame.event?.threadId, streamKind: frame.event?.streamKind, delta: frame.event?.delta,
  };
};

/** The server's own broadcaster and resume branch, with a window that never left listening beside it. */
function stream() {
  const source = ts.transpile(`
    ${between("const sseClients =", "/** Every frame is numbered")}
    ${between("const sseDeltaMaskers =", "// ── server-side event folding")}
    const resume = (since) => {
      const sent = [], client = {}, res = { write: frame => sent.push(frame) };
      ${between("const resumed = since !== null", "if (!resumed) console.log")}
      if (!resumed) return null;
      ${between("const missed = replayBuffer.filter(", "client.replayedThrough = lastSeq")}
      return sent;
    };
    ({ sseClients, broadcast, resume, cursor: () => lastSeq, slots: () => replayBuffer.length });
  `, { target: ts.ScriptTarget.ESNext });
  const made = runInNewContext(source, {
    redactSecrets, StreamSecretMasker, flushEndedMaskers, sendNow: () => {}, wants: () => true, settledReplayQuestions: () => new Map(),
    store: { messagesFor: () => [] }, replayBuffer: [], lastSeq: 0, replayFloor: 0, REPLAY_MAX: 1000, STREAM_ID: "test",
  });
  const live: string[] = [];
  made.sseClients.add({ res: { write: (frame: string) => live.push(frame) }, replayedThrough: 0 });
  const runtime = (threadId: string, event: object) => made.broadcast({ kind: "runtime", event: { threadId, turnId: `turn-${threadId}`, ...event } });
  return {
    runtime,
    delta: (threadId: string, text: string, streamKind = "assistant_text") => runtime(threadId, { type: "content.delta", streamKind, delta: text }),
    screen: () => made.broadcast({ kind: "screen", botId: "b1", png: "x".repeat(64) }),
    cursor: made.cursor as () => number,
    slots: made.slots as () => number,
    stayed: (since: number) => live.map(read).filter((frame) => frame.seq > since && frame.type !== "screen"),
    back: (since: number) => (made.resume(since) as string[] | null)?.map(read) ?? null,
  };
}

const text = (frames: Heard[], threadId: string, streamKind = "assistant_text") =>
  frames.filter((frame) => frame.type === "content.delta" && frame.threadId === threadId && frame.streamKind === streamKind).map((frame) => frame.delta).join("");
const bytes = (frames: Heard[]) => frames.reduce((sum, frame) => sum + frame.bytes, 0);
/** What a window shows of a run of text is the same in one piece or many. */
const joined = (frames: Heard[]) => frames.reduce<Array<[string, string?, string?]>>((rows, frame) => {
  const last = rows.at(-1);
  if (frame.type === "content.delta" && last?.[0] === `${frame.threadId} ${frame.streamKind}`) last[1] += frame.delta!;
  else rows.push(frame.type === "content.delta" ? [`${frame.threadId} ${frame.streamKind}`, frame.delta] : [frame.type, frame.threadId]);
  return rows;
}, []);

it("lets a phone that was away for a long answer catch up from the stream instead of loading every chat again", () => {
  const s = stream();
  s.runtime("t1", { type: "turn.started" });
  s.runtime("t2", { type: "turn.started" });
  const left = s.cursor();
  let leftHalfway = 0;
  for (let word = 0; word < 1500; word++) {
    s.delta("t1", `one${word} `);
    if (word % 3 === 0) s.delta("t2", `two${word} `);
    if (word % 100 === 0) s.screen();
    if (word === 699) leftHalfway = s.cursor();
  }
  s.runtime("t1", { type: "turn.completed", ok: true });

  const stayed = s.stayed(left);
  expect(stayed.length).toBeGreaterThan(2000);
  const back = s.back(left);
  expect(back).not.toBeNull();
  expect(s.slots()).toBeLessThanOrEqual(5);
  expect(back!.map((frame) => `${frame.threadId} ${frame.type}`)).toEqual(["t2 content.delta", "t1 content.delta", "t1 turn.completed"]);
  expect(text(back!, "t1")).toBe(text(stayed, "t1"));
  expect(text(back!, "t2")).toBe(text(stayed, "t2"));
  expect(text(back!, "t1")).toContain("one0 one1 ");
  expect(back!.map((frame) => frame.seq)).toEqual(back!.map((frame) => frame.seq).sort((a, b) => a - b));
  expect(back!.at(-1)!.seq).toBe(s.cursor());
  expect(bytes(back!)).toBeLessThan(bytes(stayed) / 5);

  const halfway = s.back(leftHalfway);
  expect(text(halfway!, "t1")).toBe(text(s.stayed(leftHalfway), "t1"));
  expect(text(halfway!, "t2")).toBe(text(s.stayed(leftHalfway), "t2"));
  expect(text(halfway!, "t1").startsWith("one700 ")).toBe(true);
});

it("keeps a chat's own steps where they stood between its text", () => {
  const s = stream();
  const left = s.cursor();
  s.runtime("t1", { type: "turn.started" });
  s.delta("t1", "Let me think. ", "reasoning_text");
  s.delta("t1", "Still thinking. ", "reasoning_text");
  s.delta("t1", "I will look. ");
  s.delta("t1", "One more thought. ", "reasoning_text");
  s.runtime("t1", { type: "item.started", itemType: "tool", title: "Read" });
  s.delta("t1", "Found it. ");
  s.delta("t2", "Another chat writes. ");
  s.delta("t1", "Here it is. ");
  s.runtime("t1", { type: "turn.completed", ok: true });
  s.runtime("t2", { type: "turn.completed", ok: true });

  const back = s.back(left)!;
  expect(joined(back.filter((frame) => frame.threadId === "t1"))).toEqual(joined(s.stayed(left).filter((frame) => frame.threadId === "t1")));
  expect(text(back, "t2")).toBe(text(s.stayed(left), "t2"));
  expect(back.filter((frame) => frame.type === "content.delta" && frame.threadId === "t1")).toHaveLength(4);
});

it("gives a screen picture no place among the frames a phone can catch up on", () => {
  const s = stream();
  s.runtime("t1", { type: "turn.started" });
  const left = s.cursor();
  for (let picture = 0; picture < 1200; picture++) s.screen();
  expect(s.back(left)).toEqual([]);
  expect(s.slots()).toBe(1);
});
