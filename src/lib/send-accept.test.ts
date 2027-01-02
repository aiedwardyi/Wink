import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { serverClockSample } from "../../server/send-clock";
import { turnSummaries } from "../../server/turn-reply";
import { serverTime } from "../../shared/send-clock";
import { nextTurnSignals, type TurnSignals } from "./turn-stage";
import { isShownMessage } from "./shown-message";
import {
  acceptedSendPaint,
  chatSendOrder,
  composerIsBusy,
  dropIdleAcceptedThinking,
  forgetAcceptedSend,
  groupBusy,
  inSendOrder,
  noteServerTime,
  receiptRejectsAcceptedSend,
  rememberAcceptedSend,
  roomSendOrder,
  sendClock,
  sendAnchor,
  settleAcceptedSend,
  shouldDropQueueChip,
  splitQueuedSends,
  turnPresenceWaiting,
  withAcceptedMessages,
} from "./send-accept";

const here = dirname(fileURLToPath(import.meta.url));
const chatView = readFileSync(join(here, "../components/ChatView.tsx"), "utf8");
const groupView = readFileSync(join(here, "../components/GroupView.tsx"), "utf8");
const composer = readFileSync(join(here, "../components/Composer.tsx"), "utf8");

const settledReply: Message = { id: "a1", role: "bot", kind: "text", text: "done", at: 1 };

describe("withAcceptedMessages", () => {
  it("hands back the same list without scanning it when no send is waiting", () => {
    const list = [settledReply];
    const scan = vi.spyOn(list, "flatMap");
    expect(withAcceptedMessages(list)).toBe(list);
    expect(withAcceptedMessages(list, [], [])).toBe(list);
    expect(scan).not.toHaveBeenCalled();
  });

  it("carries the reply a waiting send answers", () => {
    const [, held] = withAcceptedMessages([settledReply], [{ sendId: "s1", kind: "thinking", text: "yes", replyToId: "a1" }]);
    expect(held.replyToId).toBe("a1");
    const [, queued] = withAcceptedMessages([settledReply], [], [{ queueId: "q1", text: "yes", replyToId: "a1" }]);
    expect(queued.replyToId).toBe("a1");
  });

  it("paints a busy send before its POST completes and replaces it once confirmed", () => {
    const accepted = [{ sendId: "s1", kind: "sends-next" as const, text: "extra" }];
    const pending = withAcceptedMessages([settledReply], accepted);
    expect(pending).toHaveLength(2);
    expect(pending[1]).toMatchObject({ id: "s1", role: "user", text: "extra", placeholder: true });
    expect(pending[1].queued).toBeUndefined();
    const confirmed: Message = { id: "canonical", sendId: "s1", role: "user", kind: "text", text: "extra", at: 2 };
    expect(withAcceptedMessages([settledReply, confirmed], accepted)).toEqual([settledReply, confirmed]);
    const queued = [{ queueId: "s1", text: "extra" }];
    expect(withAcceptedMessages([settledReply], accepted, queued)).toHaveLength(2);
    expect(withAcceptedMessages([settledReply], [], queued)[1]).toMatchObject({ role: "user", text: "extra" });
    expect(withAcceptedMessages([settledReply, confirmed], [], queued)).toEqual([settledReply, confirmed]);
    expect(withAcceptedMessages([settledReply], [])).toEqual([settledReply]);
  });

  it("keeps the accepted time on every repaint", () => {
    const accepted = [{ sendId: "s1", kind: "sends-next" as const, text: "extra", at: 42 }];
    expect(withAcceptedMessages([settledReply], accepted).at(-1)?.at).toBe(42);
    expect(withAcceptedMessages([{ ...settledReply, at: 99 }], accepted).at(-1)?.at).toBe(42);
    expect(withAcceptedMessages([settledReply], [], [{ queueId: "q1", text: "extra", at: 42 }]).at(-1)?.at).toBe(42);
  });
});

describe("splitQueuedSends", () => {
  it("moves waiting sends out of the list and keeps a starting send in it", () => {
    const accepted = [
      { sendId: "t1", kind: "thinking" as const, text: "first" },
      { sendId: "s1", kind: "sends-next" as const, text: "next" },
    ];
    const messages = withAcceptedMessages([settledReply], accepted, [{ queueId: "q1", text: "queued" }]);
    const { listed, queued } = splitQueuedSends(messages, accepted, [{ queueId: "q1" }]);
    expect(listed.map((message) => message.id)).toEqual(["a1", "t1"]);
    expect(queued.map((message) => message.id)).toEqual(["q1", "s1"]);
  });

  it("keeps a steering engine's accepted send in the list but moves its queue entry that waits for the turn", () => {
    const accepted = [{ sendId: "s1", kind: "sends-next" as const, text: "steer" }];
    const messages = withAcceptedMessages([settledReply], accepted, [{ queueId: "q1", text: "queued" }]);
    const { listed, queued } = splitQueuedSends(messages, accepted, [{ queueId: "q1", waited: true }], true);
    expect(listed.map((message) => message.id)).toEqual(["a1", "s1"]);
    expect(queued.map((message) => message.id)).toEqual(["q1"]);
  });

  it("keeps a plain send the server held for a steering engine where it was sent", () => {
    const messages = withAcceptedMessages([settledReply], [], [{ queueId: "q1", text: "plain" }, { queueId: "q2", text: "synced" }]);
    const { listed, queued } = splitQueuedSends(messages, [], [{ queueId: "q1" }, { queueId: "q2", reason: "sync" }], true);
    expect(listed.map((message) => message.id)).toEqual(["a1", "q1"]);
    expect(queued.map((message) => message.id)).toEqual(["q2"]);
  });

  it("moves a steering engine's after-this-turn send out of the list", () => {
    const accepted = [
      { sendId: "s1", kind: "sends-next" as const, text: "steer" },
      { sendId: "s2", kind: "sends-next" as const, text: "later", after: true },
    ];
    const messages = withAcceptedMessages([settledReply], accepted);
    const { listed, queued } = splitQueuedSends(messages, accepted, [], true);
    expect(listed.map((message) => message.id)).toEqual(["a1", "s1"]);
    expect(queued.map((message) => message.id)).toEqual(["s2"]);
  });

  it("never moves a canonical message", () => {
    const landed: Message = { id: "q1", role: "user", kind: "text", text: "queued", at: 2 };
    const messages = [settledReply, landed];
    expect(splitQueuedSends(messages, [], [{ queueId: "q1" }])).toEqual({ listed: messages, queued: [] });
  });
});

describe("inSendOrder", () => {
  const row = (id: string, at: number, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text: id, at, ...extra });
  const line = (id: string, sent: number, at: number, extra: Partial<Message> = {}) => row(id, at, { role: "user", sendId: `send-${id}`, actedAt: sent, sendSeq: 1, ...extra });
  const ids = (messages: Message[]) => messages.map((message) => message.id);

  it("keeps two sends after the reply already typing, before the next block in the same turn", () => {
    const root = row("start", 1);
    const stream = { streaming: { t: "Checking" }, reasoning: {}, signal: {}, turn: { t: "0:start" }, replyTurnId: { t: "turn" } };
    const sentAfterId = sendAnchor([root], stream, "t");
    const first = line("first", 2, 6, { sentAfterId });
    const second = line("second", 3, 4, { sentAfterId, sendSeq: 2 });
    const reply = row("reply", 5, { replyTurnId: "turn" });
    const next = row("next", 7, { replyTurnId: "turn" });
    expect(chatSendOrder([root, second, first], undefined, "turn").streamBefore).toBe(first);
    const stored = [root, second, reply, first];
    expect(chatSendOrder(stored, undefined, "turn").streamBefore).toBeUndefined();
    expect(ids(chatSendOrder([...stored, next]).messages)).toEqual(["start", "reply", "first", "second", "next"]);
    expect(ids(stored)).toEqual(["start", "second", "reply", "first"]);
  });

  it("keeps a finished reply above the line that interrupted it when its first words are hidden", () => {
    const root = line("Which one?", 1, 1);
    const half = row("Blue", 3, { replyTurnId: "turn", beforeLine: true });
    const follow = line("What else?", 2, 4, { sentAfterId: "stream:turn:Which one?", steered: true });
    const whole = row("Blue pine", 5, { replyTurnId: "turn" });
    const shown = (rows: Message[]) => ids(chatSendOrder(rows).messages.filter(isShownMessage));
    expect(shown([root, half, follow])).toEqual(["Which one?", "Blue", "What else?"]);
    const saved = [root, { ...half, summarized: true }, follow, whole];
    expect(shown(saved)).toEqual(["Which one?", "Blue pine", "What else?"]);
    expect(shown(structuredClone(saved))).toEqual(shown(saved));
  });

  it.each([
    ["repeats the first and adds the new wish below the line", " The cake is ordered too.", ["ask", "me", "next"]],
    ["says only the same words where the first stood", "", ["ask", "next", "me"]],
  ])("a second answer %s", (_name, added, order) => {
    const first = "Six apricots, two lemons and a bottle of milk are ordered. The courier comes tomorrow morning around nine.";
    const me = line("me", 3, 4, { sentAfterId: "stream:turn:ask", steered: true });
    const rows = [line("ask", 1, 1), me, ...[["began", first], ["next", first + added]].map(([id, text], i) => row(id!, 5 + i, { text, replyTurnId: "turn", replySource: "answer" }))];
    const shown = () => ids(chatSendOrder(rows).messages.filter(isShownMessage));
    expect(shown()).toEqual(["ask", "began", "me", "next"]);
    const turn = turnSummaries((_thread, hidden) => { for (const one of rows) if (hidden.includes(one.id)) Object.assign(one, { summarized: true, restated: true }); });
    for (const one of rows.slice(2)) turn.note("t", "turn", one.id, one.text!, false, one as never, me);
    turn.settle("t", "turn");
    expect(shown()).toEqual(order);
    expect(chatSendOrder(rows).messages).toHaveLength(rows.length);
  });

  it.each([
    ["by another message", [["second", "Blue pine"]], ["ask", "me", "second"]],
    ["by the same message", [["first", "Blue pine"]], ["ask", "first", "me"]],
    ["by an exact repeat", [["second", "Blue"]], ["ask", "second", "me"]],
    ["after a note", [["note", "Checking."], ["second", "Blue pine"]], ["ask", "me", "note", "second"]],
    ["after two notes", [["note", "Checking."], ["more", "Found it."], ["second", "Blue pine"]], ["ask", "me", "note", "more", "second"]],
    ["by a note, before the answer", [["note", "Blue or green?"], ["second", "Take the pine."]], ["ask", "me", "note", "second"]],
  ] as const)("orders a cut reply finished %s", (_name, later, order) => {
    const me = line("me", 2, 2, { sentAfterId: "stream:turn:ask", steered: true });
    const half = row("half", 3, { text: "Blue", replyTurnId: "turn", beforeLine: true, replySource: "commentary" });
    const rows = later.map(([id, text], i) => row(id, 4 + i, { text, replyTurnId: "turn", replySource: i < later.length - 1 ? "commentary" : "final_answer" }));
    const turn = turnSummaries((_thread, hidden, completed) => {
      if (hidden.includes(half.id)) Object.assign(half, { summarized: true, restated: completed ? undefined : true });
    });
    turn.note("t", "turn", half.id, half.text!, true, half as never, me, "first");
    for (const each of rows) turn.note("t", "turn", each.id, each.text!, false, each as never, me, each.id);
    turn.settle("t", "turn");
    const saved = structuredClone([line("ask", 1, 1), me, half, ...rows]);
    expect(ids(chatSendOrder(saved).messages.filter(isShownMessage))).toEqual(order);
  });

  it("follows the newest row, not another PC's answer that waits while a turn runs here", () => {
    const root = row("start", 1);
    const stream = { streaming: { t: "Theirs" }, reasoning: {}, signal: { t: "started" as const }, turn: { t: "0:start" }, replyTurnId: { t: "theirs" }, reveal: { t: { whole: 0, ended: true, peerAt: 1 } } };
    expect(sendAnchor([root], stream, "t")).toBe("start");
    expect(sendAnchor([root], { ...stream, signal: {} }, "t")).toBe("stream:theirs:start");
  });

  it("keeps the waiting lines and the local reply above a send, with its own answer below", () => {
    const root = row("start", 1);
    const peer = { source: "pc", threadId: "t", turnId: "away", itemId: "one", text: "One", at: 2, nextOffset: 3, anchorId: root.id, branchLeafId: root.id };
    const stream = {
      streaming: { t: "Here" }, reasoning: {}, signal: { t: "started" as const }, turn: { t: "0:start" }, replyTurnId: { t: "here" },
      beside: { t: [{ ...peer, ended: true }, { ...peer, itemId: "two", text: "Two", at: 3 }] },
    };
    const send = line("follow", 4, 4, { sentAfterId: sendAnchor([root], stream, "t") });
    const own = row("here", 5, { replyTurnId: "here" });
    const answer = row("answer", 6, { replyTurnId: "new" });
    const away = [row("one", 7, { replyTurnId: "away" }), row("two", 8, { replyTurnId: "away" })];
    expect(chatSendOrder([root, send], undefined, "here").streamBefore).toBe(send);
    expect(ids(chatSendOrder([root, send, own, answer, ...away]).messages)).toEqual(["start", "one", "two", "here", "follow", "answer"]);
  });

  it("leaves the send in place when typing stops and a different turn replies", () => {
    const root = row("start", 1);
    const stream = { streaming: { t: "Checking" }, reasoning: {}, signal: {}, turn: { t: "0:start" }, replyTurnId: { t: "old" } };
    const send = line("follow", 2, 3, { sentAfterId: sendAnchor([root], stream, "t") });
    expect(sendAnchor([root], stream, "t", true)).toBe(root.id);
    expect(chatSendOrder([root, send], undefined, "new").streamBefore).toBeUndefined();
    expect(ids(chatSendOrder([root, send, row("reply", 4, { replyTurnId: "new" })]).messages)).toEqual(["start", "follow", "reply"]);
  });

  it.each([
    ["a bot posts before it is saved", [row("one", 20), row("two", 30), line("asked", 10, 40, { sentAfterId: "start" })], ["asked", "one", "two"]],
    ["the next one is saved first", [line("second", 11, 40, { sendSeq: 2 }), row("one", 45), line("asked", 10, 50)], ["asked", "second", "one"]],
    ["it is typed into a running answer", [row("tool", 20), line("asked", 10, 40, { steered: true })], ["asked", "tool"]],
  ])("keeps a group's line where it was sent when %s", (_, landed, order) => {
    const sending = { sendId: "send-asked", kind: "thinking" as const, text: "asked", at: 10, sendSeq: 1, sentAfterId: "start" };
    const shown = (saved: Message[]) => roomSendOrder(saved, [sending]).messages.map((message) => message.sendId ?? message.id);
    for (let count = 0; count <= landed.length; count++) {
      const now = shown([row("start", 1), ...landed.slice(0, count)]);
      expect(now).toEqual(["start", ...order.map((id) => (landed.find((message) => message.id === id)?.sendId ?? id))].filter((id) => now.includes(id)));
      expect(now).toContain("send-asked");
    }
  });

  it.each([null, "start"])("keeps direct turns joined after the same line (%s) in saved order", (sentAfterId) => {
    const start = sentAfterId ? [row(sentAfterId, 1)] : [];
    const saved = [...start, line("color", 10, 11, { sentAfterId }), row("blue", 30),
      line("number", 20, 21, { sentAfterId, parentId: "blue" }), row("seven", 40)];
    expect(ids(chatSendOrder(saved).messages)).toEqual(ids(saved));
  });

  it("keeps a completed turn together when the shared anchor is on an earlier page", () => {
    const saved = [line("color", 10, 11, { sentAfterId: "start" }), row("blue", 30, { turnLineId: "color" }),
      line("number", 20, 21, { sentAfterId: "start", sendSeq: 3 }), row("seven", 40)];
    expect(ids(chatSendOrder(saved).messages)).toEqual(ids(saved));
  });

  it.each([21, 41])("keeps a page's first answer above a joined send stored at %i", (at) => {
    const saved = [row("blue", 30, { turnLineId: "color" }),
      line("number", 20, at, { sentAfterId: "start", parentId: "blue" }), row("seven", 50)];
    expect(ids(chatSendOrder(saved).messages)).toEqual(ids(saved));
  });

  it.each([20, 40])("keeps the first answer on the page when two PCs started in an empty chat and the second sent at %i", (sent) => {
    const saved = [row("blue", 30, { turnLineId: "color" }),
      line("number", sent, 41, { sentAfterId: null, parentId: "blue" }), row("seven", 50)];
    expect(ids(chatSendOrder(saved).messages)).toEqual(ids(saved));
  });

  it("leaves a question of another PC with its answer, below the lines written there meanwhile", () => {
    const saved = [row("start", 1), row("one", 20), row("two", 30), line("asked", 10, 11, { sentAfterId: "start" }), row("answer", 12)];
    expect(roomSendOrder(saved).messages).toEqual(saved);
    const older = [row("start", 1), row("one", 5), line("asked", 10, 11, { sentAfterId: "start" }), row("answer", 12)];
    expect(roomSendOrder(older).messages).toBe(older);
  });

  it("puts the answer a group's line was typed into above it", () => {
    const typing = [row("start", 1), line("asked", 10, 40, { sentAfterId: "stream:turn:start" })];
    expect(roomSendOrder(typing, [], "turn").streamBefore).toBe(typing[1]);
    expect(ids(roomSendOrder([...typing, row("reply", 50, { replyTurnId: "turn" })]).messages)).toEqual(["start", "reply", "asked"]);
  });

  it("draws a landed line where it was sent, above what landed after it", () => {
    // recorded timings: the line sent at 26.694 was appended at 28.366, after the reply (28.023) and a quick answer (28.339)
    const messages = [line("weird", 24_509, 25_485), row("quick-0", 25_906), row("reply", 28_023), row("quick-1", 28_339), line("mine", 26_694, 28_366), row("quick-2", 28_979)];
    expect(ids(inSendOrder(messages))).toEqual(["weird", "quick-0", "mine", "reply", "quick-1", "quick-2"]);
  });

  it("draws a line still on its way where it was sent", () => {
    const sending: Message = { ...line("s1", 0, 2_000), actedAt: undefined, placeholder: true };
    expect(ids(inSendOrder([row("a", 1_000), row("b", 3_000), sending]))).toEqual(["a", "s1", "b"]);
  });

  it("leaves a line that waited for the turn, a line stored before send order, and rows with no send time, where they landed", () => {
    const messages = [row("a", 1_000), row("reply", 3_000), line("after", 2_000, 4_000, { waited: true }), row("peer", 5_000, { role: "user" }), line("old", 0, 6_000, { actedAt: undefined }), line("stored", 2_500, 7_000, { sendSeq: undefined })];
    expect(inSendOrder(messages)).toBe(messages);
  });

  it("draws a line above a row stamped in its millisecond, and two sends in the order sent", () => {
    const sending: Message = { ...line("s1", 0, 2_000), actedAt: undefined, placeholder: true };
    expect(ids(inSendOrder([row("a", 1_000), row("reply", 2_000), sending]))).toEqual(["a", "s1", "reply"]);
    expect(ids(inSendOrder([row("a", 1_000), row("reply", 2_000), line("mine", 2_000, 2_500)]))).toEqual(["a", "mine", "reply"]);
    const pair = [line("first", 2_000, 2_100), line("second", 2_000, 2_200)];
    expect(inSendOrder(pair)).toBe(pair);
  });

  it("draws two lines stamped alike in the order sent, whichever reached the server first", () => {
    const messages = [row("peer", 2_000), line("second", 2_001, 2_100, { sendSeq: 2 }), line("first", 2_001, 2_200, { sendSeq: 1 })];
    expect(ids(inSendOrder(messages))).toEqual(["peer", "first", "second"]);
  });

  it("hands back a heavy chat untouched when every line is in place", () => {
    const messages = Array.from({ length: 5_000 }, (_, i) => i % 2 ? row(`r${i}`, i * 10) : line(`u${i}`, i * 10 - 5, i * 10));
    expect(inSendOrder(messages)).toBe(messages);
    expect(ids(inSendOrder([...messages, row("reply", 50_010), line("mine", 50_005, 50_020)])).slice(-3)).toEqual(["r4999", "mine", "reply"]);
  });

  it("uses the whole prefix when a raw tail was displayed earlier", () => {
    const first = row("peer", 3_000);
    const reply = row("reply", 1_500);
    const earlier = line("earlier", 1_000, 2_000);
    const next = line("next", 3_001, 2_100, { sentAfterId: earlier.id });
    expect(ids(inSendOrder([first, reply, earlier, next]))).toEqual(["earlier", "peer", "reply", "next"]);
  });

  it("orders reversed receipts at the same insertion point by sequence", () => {
    const peer = row("peer", 3_000);
    const first = line("first", 3_001, 1_800, { sentAfterId: peer.id });
    const second = line("second", 1_900, 1_700, { sentAfterId: peer.id, sendSeq: 2 });
    expect(ids(inSendOrder([peer, second, first]))).toEqual(["peer", "first", "second"]);
  });

  it("keeps many late sends in their gaps around fixed replies and a held send", () => {
    const first = row("first", 1_000);
    const between = row("between", 2_000);
    const tail = Array.from({ length: 200 }, (_, i) => row(`r${i}`, 3_000 + i));
    const sends = Array.from({ length: 100 }, (_, i) => line(`s${i}`, i % 2 ? 2_001 : 1_001, 4_000 + i, { sendSeq: 100 - i }));
    const held = line("held", 4_000, 4_300);
    const ordered = inSendOrder([first, between, ...tail, held, ...sends], new Set([held.id]));
    const before = sends.filter((_, i) => i % 2 === 0).reverse();
    const after = sends.filter((_, i) => i % 2 === 1).reverse();
    expect(ordered).toEqual([first, ...before, between, ...after, ...tail, held]);
  });
});

describe("sendClock", () => {
  it("never stamps a send older than the newest row on screen", () => {
    expect(sendClock([{ at: 5_000 }], 4_000)).toBe(5_001);
    expect(sendClock([{ at: 5_000, actedAt: 9_000 }], 4_000)).toBe(9_001);
    expect(sendClock([{ at: 5_000, actedAt: 9_000, waited: true }], 4_000)).toBe(5_001);
    expect(sendClock([{ at: 3_000 }], 4_000)).toBe(4_000);
    expect(sendClock([], 4_000)).toBe(4_000);
    expect(sendClock([{ at: 9_000 }, { at: 3_000, actedAt: 2_000 }], 4_000)).toBe(9_001);
  });

  it("follows the latest server clock sample after a step back", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      noteServerTime(10_000);
      vi.advanceTimersByTime(400);
      expect(sendClock()).toBe(10_400);
      noteServerTime(8_400);
      expect(sendClock()).toBe(8_400);
      vi.advanceTimersByTime(100);
      expect(sendClock()).toBe(8_500);
    } finally {
      noteServerTime();
      vi.useRealTimers();
    }
  });
});

describe("serverTime", () => {
  it("knows a clock that is off, holds still on a late sample and runs on through a sleep", () => {
    vi.useFakeTimers();
    vi.setSystemTime(500_000);
    try {
      noteServerTime(380_000);
      expect(serverTime()).toBe(380_000);
      noteServerTime(376_000);
      expect(serverTime()).toBe(380_000);
      vi.setSystemTime(560_000);
      expect(serverTime()).toBe(440_000);
      noteServerTime(560_000);
      expect(serverTime()).toBe(560_000);
      noteServerTime(440_000, -120_000);
      expect(serverTime()).toBe(440_000);
    } finally {
      noteServerTime();
      vi.useRealTimers();
    }
  });
});

describe("serverTime tells a late sample from a changed clock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(500_000);
    noteServerTime(500_000);
    vi.advanceTimersByTime(30_000);
  });
  afterEach(() => {
    noteServerTime();
    vi.useRealTimers();
  });

  it.each([12_000, 25_000, 300_000])("a sample %i ms late changes nothing", (late) => {
    noteServerTime(Date.now() - late);
    expect(serverTime()).toBe(Date.now());
  });

  it("nor does a late one after a sleep", () => {
    vi.setSystemTime(Date.now() + 3_600_000);
    noteServerTime(Date.now() - 12_000);
    expect(serverTime()).toBe(Date.now());
  });

  it.each([120_000, -120_000])("this device's clock set by %i ms is followed", (by) => {
    const real = Date.now();
    vi.setSystemTime(real + by);
    noteServerTime(real);
    expect(serverTime()).toBe(real);
  });

  it("a clock set forward is followed to the second though its sample is late", () => {
    const real = Date.now();
    vi.setSystemTime(real + 120_000);
    noteServerTime(real - 12_000);
    expect(Math.abs(serverTime() - real)).toBeLessThan(1_000);
  });

  it.each([120_000, -120_000])("the server's clock set by %i ms is followed", (by) => {
    noteServerTime(Date.now() + by, by);
    expect(serverTime()).toBe(Date.now() + by);
  });

  it("and the server tells by how much its clock was set", () => {
    vi.useRealTimers();
    const before = serverClockSample(), real = Date.now;
    const set = vi.spyOn(Date, "now").mockImplementation(() => real() - 120_000);
    const after = serverClockSample();
    set.mockRestore();
    expect(Math.abs(after.moved - before.moved + 120_000)).toBeLessThan(100);
  });

  it("an answer older than its question shows a server that came back with another clock", () => {
    const asked = Date.now();
    vi.advanceTimersByTime(200);
    noteServerTime(Date.now() - 120_000, 0, asked);
    expect(serverTime()).toBe(Date.now() - 120_000);
  });
});

describe("acceptedSendPaint", () => {
  it("starts Thinking on an idle send and Sends-next on a busy follow-up", () => {
    expect(acceptedSendPaint({ alreadyBusy: false })).toEqual({ kind: "thinking" });
    expect(acceptedSendPaint({ alreadyBusy: true })).toEqual({ kind: "sends-next" });
  });
});

describe("turnPresenceWaiting", () => {
  it("stays visible from an automatic dispatch through intermediate replies until completion", () => {
    let signals: TurnSignals = {};
    for (const event of ["dispatched", "started", "settled-message", "retrying", "settled-message"] as const) {
      signals = nextTurnSignals(signals, "t1", event);
      expect(turnPresenceWaiting({ busy: true, turnActive: signals.t1 !== undefined, lastMessage: settledReply }), event).toBe(true);
    }
    signals = nextTurnSignals(signals, "t1", "completed");
    expect(turnPresenceWaiting({ busy: true, turnActive: signals.t1 !== undefined, lastMessage: settledReply })).toBe(false);
  });

  it("does not show work for an idle bot or an approval wait with a retained signal", () => {
    expect(turnPresenceWaiting({ busy: false, turnActive: true, lastMessage: settledReply })).toBe(false);
    expect(turnPresenceWaiting({ busy: true, turnActive: true, activity: "waiting-on-you", lastMessage: settledReply })).toBe(false);
  });

  it("shows Thinking in the same tick as an accepted idle send, even under a settled reply", () => {
    expect(
      turnPresenceWaiting({
        busy: false,
        lastMessage: settledReply,
        accepted: [{ sendId: "s1", kind: "thinking", text: "next" }],
      }),
    ).toBe(true);
  });

  it("keeps end-of-stream jitter hidden when nothing new was accepted", () => {
    expect(turnPresenceWaiting({ busy: true, lastMessage: settledReply })).toBe(false);
  });

  it("does not paint Thinking for a queued follow-up", () => {
    expect(
      turnPresenceWaiting({
        busy: true,
        lastMessage: settledReply,
        accepted: [{ sendId: "s2", kind: "sends-next", text: "later" }],
      }),
    ).toBe(false);
  });
});

describe("composerIsBusy", () => {
  it("treats an accepted start-turn as busy before the server echoes it", () => {
    expect(composerIsBusy(false, [{ sendId: "s1", kind: "thinking", text: "hi" }])).toBe(true);
    expect(composerIsBusy(false, [{ sendId: "s2", kind: "sends-next", text: "later" }])).toBe(false);
    expect(composerIsBusy(true, [])).toBe(true);
    expect([{ working: true }, { working: true, helping: true }, { working: false }].map(groupBusy)).toEqual([true, false, false]);
  });
});

describe("accepted send bookkeeping", () => {
  it("remembers and forgets by sendId without clobbering another thread", () => {
    const first = rememberAcceptedSend({}, "t1", { sendId: "s1", kind: "thinking", text: "hi" });
    const both = rememberAcceptedSend(first, "t2", { sendId: "s2", kind: "sends-next", text: "later" });
    expect(forgetAcceptedSend(both, "t1", "s1")).toEqual({
      t2: [{ sendId: "s2", kind: "sends-next", text: "later" }],
    });
  });

  it("drops Thinking on an idle snapshot thread and keeps Sends-next", () => {
    const accepted = rememberAcceptedSend(
      rememberAcceptedSend({}, "t1", { sendId: "think", kind: "thinking", text: "hi" }),
      "t1",
      { sendId: "queue", kind: "sends-next", text: "later" },
    );
    expect(dropIdleAcceptedThinking(accepted, [{ threadId: "t1", busy: false }]).t1).toEqual([
      { sendId: "queue", kind: "sends-next", text: "later" },
    ]);
    expect(dropIdleAcceptedThinking(accepted, [{ threadId: "t1", busy: true }])).toBe(accepted);
  });

  it("rejects an accepted send when the POST receipt says dispatch failed", () => {
    expect(receiptRejectsAcceptedSend({ dispatchFailed: true })).toBe(true);
    expect(receiptRejectsAcceptedSend({ dispatchFailed: true, queued: true })).toBe(true);
    expect(receiptRejectsAcceptedSend({ cancelled: true })).toBe(true);
    expect(receiptRejectsAcceptedSend({ ok: true })).toBe(false);
    expect(receiptRejectsAcceptedSend({ queued: true, queueId: "q1" })).toBe(false);
    expect(receiptRejectsAcceptedSend(null)).toBe(false);
  });

  it("lets POST settle only a Sends-next chip, not Thinking", () => {
    const accepted = rememberAcceptedSend(
      rememberAcceptedSend({}, "t1", { sendId: "think", kind: "thinking", text: "hi" }),
      "t1",
      { sendId: "queue", kind: "sends-next", text: "later" },
    );
    const settled = settleAcceptedSend(accepted, "t1", "think");
    expect(settled.t1?.map((entry) => entry.sendId)).toEqual(["think", "queue"]);
    expect(settleAcceptedSend(settled, "t1", "queue").t1).toEqual([
      { sendId: "think", kind: "thinking", text: "hi" },
    ]);
  });
});

describe("queue cancel chrome", () => {
  it("does not drop a chip while the server says that send is already running", () => {
    expect(shouldDropQueueChip({ cancelled: false, running: true })).toBe(false);
    expect(shouldDropQueueChip({ cancelled: true })).toBe(true);
    expect(shouldDropQueueChip({ cancelled: false, running: false })).toBe(false);
  });
});

describe("send-accept wiring", () => {
  it("paints Thinking and Sends-next from accepted-send helpers, not POST wait", () => {
    expect(chatView).toContain("turnPresenceWaiting");
    expect(groupView).toContain("turnPresenceWaiting");
    expect(composer).toContain("composerIsBusy");
    expect(chatView).toContain("withAcceptedMessages");
  });

  it("clears optimistic Thinking from a dispatch-failed receipt, not hydrate", () => {
    const store = readFileSync(join(here, "../state/store.tsx"), "utf8");
    expect(store).toContain("receiptRejectsAcceptedSend");
    expect(store).toContain("shouldDropQueueChip");
  });
});
