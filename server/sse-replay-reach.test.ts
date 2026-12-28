import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";

import { flushEndedMaskers, redactSecrets, StreamSecretMasker } from "../shared/redact.ts";
import { alertWasRead } from "../shared/alert.ts";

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
function stream(chats: { threadId: string; readAt?: number; unread?: boolean; notifications?: boolean }[] = [], joined: { through: number; status?: string } = { through: 0 }) {
  const source = ts.transpile(`
    ${between("const sseClients =", "/** Every frame is numbered")}
    ${between("const sseDeltaMaskers =", "// ── server-side event folding")}
    let boundary;
    const resume = (since) => {
      const sent = [], client = {}, res = { write: frame => {
        if (frame.startsWith("data: ")) boundary = JSON.parse(frame.slice(6)).cursor;
        else sent.push(frame);
      } };
      ${between("const resumed = since !== null", "if (!resumed) console.log")}
      if (!resumed) return null;
      ${between("const replay = resumed ?", "client.replayedThrough = lastSeq")}
      }
      return sent;
    };
    ({ sseClients, broadcast, resume, boundary: () => boundary, cursor: () => lastSeq, slots: () => replayBuffer.length });
  `, { target: ts.ScriptTarget.ESNext });
  const replayBuffer: Array<{ seq: number }> = [];
  const made = runInNewContext(source, {
    redactSecrets, StreamSecretMasker, flushEndedMaskers, sendNow: () => {}, wants: () => true, settledReplayQuestions: () => new Map(),
    alertWasRead, serverClockSample: () => 0, joinedRoom: () => ({ status: joined.status ?? "joined" }), joinedReadThrough: () => joined.through, store: {
      messagesFor: () => [],
      groupByThread: (id: string) => chats.find(chat => chat.threadId === id && id === "group"),
      bot: () => chats[0],
    }, replayBuffer, lastSeq: 0, replayFloor: 0, REPLAY_MAX: 1000, STREAM_ID: "test",
  });
  const live: string[] = [];
  made.sseClients.add({ res: { write: (frame: string) => live.push(frame) }, replayedThrough: 0 });
  const runtime = (threadId: string, event: object) => made.broadcast({ kind: "runtime", event: { threadId, turnId: `turn-${threadId}`, ...event } });
  return {
    replayBuffer,
    runtime,
    approval: (threadId: string) => made.broadcast({ kind: "notify", notification: { kind: "approval", botId: "b1", threadId, cardId: "pending" }, at: Date.now() }),
    room: (roomSeq: number) => made.broadcast({ kind: "notify", notification: { kind: "room", botId: "joined:r", threadId: "joined:r", roomSeq }, at: 10 }),
    notify: (threadId: string, at: number, replyAt?: number) => made.broadcast({ kind: "notify", notification: { kind: "done", botId: "b1", threadId, replyAt }, at }),
    delta: (threadId: string, text: string, streamKind = "assistant_text") => runtime(threadId, { type: "content.delta", streamKind, delta: text }),
    screen: () => made.broadcast({ kind: "screen", botId: "b1", png: "x".repeat(64) }),
    boundary: made.boundary as () => string,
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

it.each([4, 60])("checks only the %i new events and the phone's last event", (missed) => {
  const s = stream();
  const send = () => s.runtime("t", { type: "turn.started" });
  for (let i = 0; i < 500; i++) send();
  const since = s.cursor();
  for (let i = 0; i < missed; i++) send();
  const reads = new Set<number>();
  for (const slot of s.replayBuffer) {
    const seq = slot.seq;
    Object.defineProperty(slot, "seq", { get() { reads.add(seq); return seq; } });
  }
  expect(s.back(since)).toEqual(s.stayed(since));
  expect(reads.size).toBe(missed + 1);
});

it("leaves already read alerts out of a second window's replay even after a newer reply", () => {
  const bot = { threadId: "direct", readAt: 1, unread: true };
  const group = { threadId: "group", readAt: 1, unread: true };
  const s = stream([bot, group]);
  s.notify("direct", 2);
  s.notify("group", 3);
  s.notify("other-task", 3);
  expect(s.back(0)?.map(frame => frame.seq)).toEqual([1, 2, 3]);
  bot.readAt = 4;
  group.readAt = 4;
  group.unread = false;
  s.notify("direct", 5);
  expect(s.stayed(0)).toHaveLength(4);
  expect(s.back(0)?.map(frame => frame.seq)).toEqual([3, 4]);
});

it("matches the read to the reply on screen even when the turn finished later", () => {
  const bot = { threadId: "direct", readAt: 1, unread: true };
  const s = stream([bot]);
  s.notify("direct", 30, 10);
  bot.readAt = 10;
  bot.unread = false;
  expect(s.back(0)).toEqual([]);
  bot.unread = true;
  s.notify("direct", 50, 40);
  expect(s.back(0)?.map(frame => frame.seq)).toEqual([2]);
});

it("keeps a new unread reply after a read from a fast PC", () => {
  const s = stream([{ threadId: "group", readAt: Date.now() + 300_000, unread: true }]);
  s.notify("group", Date.now(), Date.now() - 1);
  expect(s.back(0)).toHaveLength(1);
});

it("applies a later mute before replaying the direct and group alerts it covers", () => {
  const bot = { threadId: "direct", notifications: true };
  const s = stream([bot, { threadId: "group" }]);
  s.notify("direct", 10);
  s.notify("group", 11);
  expect(s.back(0)).toHaveLength(2);
  bot.notifications = false;
  expect(s.back(0)).toEqual([]);
});

it("only replays joined room lines past the read marker, even with another unread line", () => {
  const joined = { through: 1 };
  const s = stream([], joined);
  s.room(2);
  s.room(3);
  expect(s.back(0)).toHaveLength(2);
  joined.through = 2;
  expect(s.back(0)?.map(frame => frame.seq)).toEqual([2]);
  joined.through = 3;
  expect(s.back(0)).toEqual([]);
});

it("keeps an open request when a fast PC's read time is in the future", () => {
  const s = stream([{ threadId: "direct", readAt: Date.now() + 300_000, unread: false }]);
  s.approval("direct");
  expect(s.back(0)).toHaveLength(1);
});

it("leaves lines and questions in a room that has been left out of replay", () => {
  const joined = { through: 1, status: "joined" };
  const s = stream([], joined);
  s.room(2);
  s.approval("joined:r");
  expect(s.back(0)).toHaveLength(2);
  joined.status = "left";
  expect(s.back(0)).toEqual([]);
  joined.status = "removed";
  expect(s.back(0)).toEqual([]);
});

it("ends a wake replay at the last delivered frame when a screen was skipped", () => {
  const s = stream();
  s.runtime("a", { type: "turn.started" });
  s.screen();
  expect(s.back(0)).toHaveLength(1);
  expect(s.boundary()).toBe("test:1");
  expect(s.back(1)).toHaveLength(0);
  expect(s.boundary()).toBe("test:1");
});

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
