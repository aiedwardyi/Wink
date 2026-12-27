import { afterEach, describe, expect, it } from "vitest";

import { askStates } from "../shared/open-question.ts";
import type { Message } from "./store.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";
import { closeTwoPcs, copy, edits, HIGH, LOW, meet, MIDDLE, says, texts, twoPc, types, visible, type TwoPc } from "./testing/two-pcs.ts";

afterEach(closeTwoPcs);

type Writes = (pc: TwoPc) => Promise<unknown>;
const comm = (text: string, tool: Message["tool"], link: Partial<NonNullable<Message["comm"]>>): Writes => (pc) => says(pc, text, { kind: "activity", tool, comm: { groupId: "pair", withBotId: "ivy", withName: "Ivy", withColor: "blue", ...link }, replySource: undefined });
const asks = comm("Message", { name: "Message to @Ivy" }, { peer: "message" });
const hears = comm("Reply", { name: "Reply from @Ivy" }, { peer: "reply", taskId: "ask" });

/** Every PC shows `want`, also after a restart. */
async function show(pcs: TwoPc[], want: string[]): Promise<void> {
  for (const again of [false, true]) {
    if (again) {
      for (const pc of pcs) await pc.call("restart");
      await meet(...pcs);
    }
    for (const pc of pcs) expect(texts(await pc.snapshot()).filter(Boolean)).toEqual(want);
  }
}

/** "Old ticket" is answered on every PC, then the first PC's bot is at work on "Keep ticket". */
async function busyBelow(...pcs: TwoPc[]): Promise<Message> {
  const [home, laptop] = pcs as [TwoPc, TwoPc];
  for (const pc of pcs) await pc.call("still");
  await types(home, "Start");
  await meet(...pcs);
  const old = await types(laptop, "Old ticket");
  await says(laptop, "Old answer");
  await meet(...pcs);
  await home.call("live", { value: true });
  await types(home, "Keep ticket");
  return old;
}

describe("a message corrected while the bot on another PC answers one below it", { timeout: 90_000 }, () => {
  const orders = [[LOW, HIGH], [HIGH, LOW]].flatMap(([home, laptop]) => [false, true].flatMap((seen) => [false, true].map((early) => [home!, laptop!, seen, early] as const)));
  it.each(orders)("stays corrected (writers %s and %s, the line below seen: %s, the correction there before the answer: %s)", async (first, second, seen, early) => {
    const [home, laptop] = [twoPc("home", first), twoPc("laptop", second)];
    const old = await busyBelow(home, laptop);
    if (seen) await copy(home, laptop);
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer");
    if (early) await copy(laptop, home);
    await says(home, "Kept");
    await home.call("live", { value: false });
    await meet(home, laptop);
    await show([home, laptop], ["Start", "New ticket", "New answer", "Keep ticket", "Kept"]);
  });

  it("stays corrected on a third PC too", async () => {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)] as const;
    const old = await busyBelow(...pcs);
    await edits(pcs[1], old, "New ticket");
    await says(pcs[1], "New answer");
    await says(pcs[0], "Kept");
    await pcs[0].call("live", { value: false });
    await meet(...pcs);
    await show([...pcs], ["Start", "New ticket", "New answer", "Keep ticket", "Kept"]);
  });

  it("goes back to the first version once that is picked", async () => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const old = await busyBelow(home, laptop);
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer");
    await laptop.call("head", { id: old.id });
    await says(home, "Kept");
    await home.call("live", { value: false });
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Old ticket", "Old answer", "Keep ticket", "Kept"]);
  });
});

describe("two PCs that both had the message and its answer", { timeout: 60_000 }, () => {
  async function both(first: string, second: string, ...does: Writes[]): Promise<{ home: TwoPc; laptop: TwoPc; old: Message }> {
    const [home, laptop] = [twoPc("home", first), twoPc("laptop", second)];
    for (const pc of [home, laptop]) await pc.call("still");
    await types(home, "Start");
    const old = await types(home, "Old ticket");
    for (const write of does) await write(home);
    await says(home, "Old answer");
    await copy(home, laptop);
    return { home, laptop, old };
  }

  const lines = [[LOW, HIGH, false], [HIGH, LOW, false], [LOW, HIGH, true], [HIGH, LOW, true]] as const;
  it.each([[], [asks, hears]].flatMap((does) => lines.map((line) => [...line, does.length > 0, does] as const)))("keep a line below it unless its answer had come to its end (writers %s and %s, the end there: %s, another bot was asked: %s)", async (first, second, whole, _asked, does) => {
    const { home, laptop, old } = await both(first, second, ...does);
    await types(home, "Keep ticket");
    await says(home, "Kept");
    const { packets, ...batch } = await home.call<LivePacketBatch>("packets");
    await laptop.call("ingest", { batch: { ...batch, packets: whole ? packets : packets.slice(0, -1) } });
    await laptop.call("pull");
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer");
    await meet(home, laptop);
    await show([home, laptop], ["Start", "New ticket", "New answer", ...whole ? [] : ["Keep ticket", "Kept"]]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keep a typed answer with the question it answers when the correction got a question of its own (writers %s and %s)", async (first, second) => {
    const { home, laptop, old } = await both(first, second);
    const asks = (pc: TwoPc, text: string) => says(pc, text, { kind: "options", card: { title: text, subtitle: text, options: [], askUser: true, staysOpen: true }, replySource: undefined });
    await types(home, "Plan");
    await asks(home, "Which day?");
    await copy(home, laptop);
    await edits(laptop, old, "New ticket");
    await asks(laptop, "Which seat?");
    await types(home, "Monday");
    await says(home, "Booked");
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      const answered = [...askStates(visible(await pc.snapshot()))].flatMap(([card, state]) => state.state === "answered" ? [[card.text, state.by?.text]] : []);
      expect(answered).toEqual([["Which day?", "Monday"]]);
    }
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keep what a bot said by itself above the line typed below it (writers %s and %s)", async (first, second) => {
    const { home, laptop, old } = await both(first, second);
    await says(home, "Note", { kind: "note", origin: "home", replySource: undefined });
    await says(home, "Woken", { replyTurnId: "other", turnStart: "note" });
    await types(home, "Keep ticket");
    await says(home, "Kept");
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer");
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(texts(await pc.snapshot())).toEqual(expect.arrayContaining(["Note", "Woken", "Keep ticket", "Kept"]));
  });
});

describe("a question answered on one PC and corrected on the other once both had it", { timeout: 90_000 }, () => {
  const orders = [[LOW, HIGH], [HIGH, LOW]].flatMap(([home, laptop]) => [true, false].map((early) => [home!, laptop!, early] as const));

  /** The question and its answer stand on every PC, with what `below` writes under them. */
  async function asked(pcs: readonly TwoPc[], below?: (home: TwoPc) => Promise<unknown>): Promise<Message> {
    for (const pc of pcs) await pc.call("still");
    await types(pcs[0]!, "Start");
    await says(pcs[0]!, "Hello");
    const old = await types(pcs[0]!, "Old ticket");
    await says(pcs[0]!, "Old answer");
    await below?.(pcs[0]!);
    await meet(...pcs);
    return old;
  }

  /** The second PC corrects it; `early` sends the correction on before its answer is there. */
  async function corrects(pcs: readonly TwoPc[], old: Message, early: boolean, text = "New"): Promise<Message> {
    const laptop = pcs[1]!;
    await laptop.call("live", { value: true });
    const edit = await edits(laptop, old, `${text} ticket`);
    if (early) for (const pc of pcs) if (pc !== laptop) await copy(laptop, pc);
    await says(laptop, `${text} answer`);
    await laptop.call("live", { value: false });
    await laptop.call("settle");
    await meet(...pcs);
    return edit;
  }

  it.each(orders)("shows only the correction (writers %s and %s, it arrives before its answer: %s)", async (first, second, early) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    await corrects(pcs, await asked(pcs), early);
    await show(pcs, ["Start", "Hello", "New ticket", "New answer"]);
  });

  it.each([true, false])("shows only the correction on a third PC too (it arrives before its answer: %s)", async (early) => {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)];
    await corrects(pcs, await asked(pcs), early);
    await show(pcs, ["Start", "Hello", "New ticket", "New answer"]);
  });

  it.each(orders)("keeps what the bot wrote by itself below it (writers %s and %s, the correction arrives before its answer: %s)", async (first, second, early) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    const old = await asked(pcs, async (home) => {
      await says(home, "Note", { kind: "note", origin: "home", replySource: undefined });
      await says(home, "Woken", { replyTurnId: "other", turnStart: "note" });
    });
    await corrects(pcs, old, early);
    await show(pcs, ["Start", "Hello", "New ticket", "New answer", "Note", "Woken"]);
  });

  const answer = { replyTurnId: "answer" };
  const post: Writes = (pc) => says(pc, "Post", { kind: "note", origin: "home", workerSessionId: "helper", replySource: undefined });
  const routine: Writes = (pc) => says(pc, "Post", {
    kind: "routine.run", replySource: undefined,
    routineRun: { runId: "run", routineId: "routine", routineName: "Alarm", status: "completed", runOn: "maus", scheduledFor: 1, wake: true },
  });
  const starts: Writes = (pc) => says(pc, "Looking", { ...answer, replySource: "commentary" });
  const ends: Writes = (pc) => says(pc, "Old answer", answer);
  const tool: Writes = (pc) => says(pc, "Tool", { kind: "activity", tool: { name: "Read", ok: true }, replySource: undefined });
  const woken: Writes = (pc) => says(pc, "Woken", { replyTurnId: "wake", turnStart: "note" });
  const rang: Writes = (pc) => says(pc, "Woken", { replyTurnId: "wake", turnStart: "alarm" });
  const cutOff: Writes = (pc) => says(pc, "Woken", { replySource: undefined, turnStart: "note", stopped: true });
  const asksLong = comm("Message", { name: "Message to @Ivy" }, { peer: "message", taskId: "ask" });
  const asksBusy = comm("Waited", { name: "@Ivy replied", ok: true }, { taskId: "later", asked: true, deliver: "queued", state: "done" });
  const hearsLater = comm("Late", { name: "Reply from @Ivy" }, { peer: "reply", taskId: "later" });
  const silent = comm("Silent", { name: "No reply from @Ivy", ok: false }, { taskId: "ask", state: "failed" });
  const handsOver = comm("Job", { name: "Delivered to @Ivy" }, { taskId: "job" });
  const unsent = comm("Unsent", { name: "Not sent to @Ivy", ok: false }, { taskId: "job", state: "dropped" });
  const jobDone = comm("Job done", { name: "Reply from @Ivy" }, { peer: "reply", taskId: "job" });
  const written = comm("From Ivy", { name: "Message from @Ivy" }, { peer: "from" });
  const failed: Writes = (pc) => says(pc, "Failed", { kind: "activity", tool: { name: "error: No engine", ok: false }, replySource: undefined, turnStart: "typed" });
  const speech: Writes = (pc) => types(pc, "Speech", { call: { id: "call" } });
  const card = (reply: string): Writes => async (pc) => {
    const replyId = (await pc.snapshot()).disk.find(({ text }) => text === reply)!.id;
    await says(pc, "Which paint?", { kind: "options", card: { title: "Paint", subtitle: "Which paint?", options: [], askUser: true, staysOpen: true, replyId }, replySource: undefined });
  };
  const question = async (pc: TwoPc) => (await pc.snapshot()).disk.find(({ text }) => text === "Old ticket")!.id;
  const resumed: Writes = async (pc) => {
    const turnLineId = await question(pc);
    await says(pc, "Old answer", { replyTurnId: "resumed", turnLineId });
    await says(pc, "Tool", { kind: "activity", tool: { name: "Read", ok: true }, replySource: undefined, turnLineId });
  };
  const vote = (botId: string): Writes => async (pc) => says(pc, "Old vote", { replyTurnId: botId, turnLineId: await question(pc), from: { botId, name: botId, color: "blue" }, vote: { pick: "go" } });
  const besides: Array<[string, Writes[], string[]]> = [
    ["before the first word", [post, ends, woken], ["Post", "Woken"]],
    ["in the middle", [starts, post, tool, ends, routine, tool, woken, speech], ["Post", "Post", "Tool", "Woken"]],
    ["between words that name two turns", [starts, post, (pc) => says(pc, "Old answer", { replyTurnId: "retry" }), woken], ["Post", "Woken"]],
    ["above the question card", [starts, tool, post, card("Looking")], ["Post"]],
    ["above the rest of an answer that was cut off", [ends, tool, post, resumed, woken], ["Post", "Woken"]],
    ["between two votes", [vote("one"), post, vote("two"), woken], ["Post", "Woken"]],
    ["at the end", [ends, post], ["Post"]],
    ["below a question that was stopped before an answer", [tool, post, tool, woken, tool], ["Post", "Tool", "Woken", "Tool"]],
    ["above the error its question ended on", [routine, failed, rang], ["Post", "Woken"]],
    ["above a woken reply that was stopped", [ends, post, tool, cutOff], ["Post", "Tool", "Woken"]],
    ["below a line that started no turn", [starts, (pc) => types(pc, "Steer", { steered: true }), post, ends, woken], ["Post", "Woken"]],
    ["that 1.0.356 moved alone", [ends, woken, tool, card("Woken")], ["Woken", "Tool", "Which paint?"]],
    ["between a message to a bot and its reply", [asks, post, hears, ends], ["Post"]],
    ["between a message to a bot and its reply when no answer came", [ends, asks, post, hears], ["Post"]],
    ["between a message to a bot and word that no reply comes", [starts, asks, post, silent, ends], ["Post"]],
    ["between a message to a bot and a late reply", [asksLong, ends, post, hears, woken], ["Post", "Woken"]],
    ["above the words before a message to a bot", [post, ends, asks, hears], ["Post"]],
    ["between two messages to a bot that was still at the first", [starts, asks, asksBusy, post, hears, hearsLater, ends], ["Post"]],
    ["that the bot asked a busy one about", [ends, post, asksBusy, hearsLater, woken], ["Post", "Waited", "Late", "Woken"]],
    ["that the bot asked another one about", [ends, post, asks, hears, woken], ["Post", "Message", "Reply", "Woken"]],
    ["that a late reply answers", [ends, post, asksLong, woken, hears, (pc) => says(pc, "Told", { replyTurnId: "told", turnStart: "note" })], ["Post", "Message", "Woken", "Reply", "Told"]],
    ["that is the reply to a message above the question", [ends, hears, woken], ["Reply", "Woken"]],
    ["that is a job handed over and its result", [asks, hears, handsOver, ends, jobDone, woken], ["Job", "Job done", "Woken"]],
    ["that is a job queued between a message to the same bot and its reply", [asks, handsOver, hears, ends, jobDone, woken], ["Job", "Job done", "Woken"]],
    ["that another bot wrote", [ends, written, woken], ["From Ivy", "Woken"]],
  ];
  it.each(besides.flatMap(([place, writes, stay]) => [[LOW, HIGH], [HIGH, LOW]].map(([home, laptop]) => [place, home!, laptop!, writes, stay] as const)))("keeps a post %s and what it woke the bot for, and nothing of the old answer (writers %s and %s)", async (_place, first, second, writes, stay) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    for (const pc of pcs) await pc.call("still");
    await types(pcs[0]!, "Start");
    const old = await types(pcs[0]!, "Old ticket");
    for (const write of writes) await write(pcs[0]!);
    await meet(...pcs);
    const before = visible(await pcs[1]!.snapshot());
    await corrects(pcs, old, first === LOW);
    await show(pcs, ["Start", "New ticket", "New answer", ...stay]);
    const kept = new Set(visible(await pcs[1]!.snapshot()).map(({ id }) => id));
    await pcs[1]!.call("head", { id: old.id });
    await meet(...pcs);
    await show(pcs, before.filter(({ id, text }) => text === "Start" || !kept.has(id)).map(({ text }) => text!));
  });

  /** What a bot asked another one stands with the question it did so for. */
  const exchanges: Array<[string, Writes[]]> = [
    ["its reply", [asks, hears]],
    ["its reply and the answer", [starts, asks, hears, tool, ends]],
    ["its reply behind a second one that was never sent", [asks, unsent, hears, ends]],
    ["word that no reply comes", [asks, silent, ends]],
    ["word that no reply comes behind a second one that was never sent", [asks, unsent, silent, ends]],
    ["a late reply and what that woke the bot for", [asksLong, ends, hears, tool, woken]],
    ["a late reply after a stop", [asksLong, hears, woken]],
  ];
  it.each(exchanges.flatMap(([back, writes]) => [[LOW, HIGH], [HIGH, LOW]].flatMap(([home, laptop]) => [0, 1].map((editor) => [back, home!, laptop!, editor, writes] as const))))("leaves a message to a bot and %s with the question (writers %s and %s, corrected on PC %s)", async (_back, first, second, editor, writes) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    for (const pc of pcs) await pc.call("still");
    await types(pcs[0]!, "Start");
    const old = await types(pcs[0]!, "Old ticket");
    for (const write of writes) await write(pcs[0]!);
    await meet(...pcs);
    const before = visible(await pcs[1]!.snapshot()).map(({ text }) => text!);
    await corrects(editor ? pcs : pcs.toReversed(), old, first === LOW);
    await show(pcs, ["Start", "New ticket", "New answer"]);
    await pcs[1]!.call("head", { id: old.id });
    await meet(...pcs);
    await show(pcs, before);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("leaves a message to a bot and its reply with a later question asked again below the correction (writers %s and %s)", async (first, second) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    const old = await asked(pcs, async (home) => {
      await types(home, "Ask Ivy", { turnModel: { instanceId: "test", model: "test" } });
      await asks(home);
      await hears(home);
    });
    await edits(pcs[0]!, old, "New ticket");
    await types(pcs[0]!, "Ask Ivy", { waited: true });
    await says(pcs[0]!, "New answer");
    await meet(...pcs);
    await show(pcs, ["Start", "Hello", "New ticket", "Ask Ivy", "New answer"]);
    await pcs[1]!.call("head", { id: old.id });
    await meet(...pcs);
    await show(pcs, ["Start", "Hello", "Old ticket", "Old answer", "Ask Ivy", "Message", "Reply"]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]].flatMap(([home, laptop]) => [0, 1].map((at) => [home!, laptop!, at] as const)))("puts no line typed on another PC between a question and the message to a bot and its reply (writers %s and %s, typed after row %s)", async (first, second, at) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    for (const pc of pcs) await pc.call("still");
    await types(pcs[0]!, "Start");
    await meet(...pcs);
    for (const [index, write] of [(pc: TwoPc) => types(pc, "Ask Ivy"), asks, hears].entries()) {
      await write(pcs[0]!);
      if (index !== at) continue;
      await types(pcs[1]!, "Crates?");
      await says(pcs[1]!, "Two");
    }
    await meet(...pcs);
    await show(pcs, ["Start", "Ask Ivy", "Message", "Reply", "Crates?", "Two"]);
  });

  /** 1.0.356 wrote neither what began a turn nor the question it goes on with. */
  const plain = (text: string, patch: Partial<Message> = {}): Writes => (pc) => says(pc, text, { replyTurnId: text, turnStart: undefined, ...patch });
  const older: Array<[string, Writes[]]> = [
    ["an answer that went on below a post", [plain("First"), post, plain("Rest")]],
    ["an answer below words on the way and a post", [plain("First", { replySource: "commentary" }), post, plain("Rest")]],
    ["an answer that went on with no post between", [plain("First"), plain("Rest")]],
    ["an answer that was cut off and went on below a post", [plain("First", { replyTurnId: undefined, replySource: undefined, stopped: true }), post, plain("Rest")]],
    ["what a post woke the bot for", [post, plain("Woken")]],
  ];
  it.each(older.flatMap(([line, writes]) => [[LOW, HIGH], [HIGH, LOW]].map(([home, laptop]) => [line, home!, laptop!, writes] as const)))("leaves %s whole with its question when 1.0.356 wrote it (writers %s and %s)", async (_line, first, second, writes) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    for (const pc of pcs) await pc.call("still");
    await types(pcs[0]!, "Start");
    const old = await types(pcs[0]!, "Old ticket");
    for (const write of writes) await write(pcs[0]!);
    await meet(...pcs);
    const before = visible(await pcs[1]!.snapshot()).map(({ text }) => text!);
    await corrects(pcs, old, first === LOW);
    await show(pcs, ["Start", "New ticket", "New answer"]);
    await pcs[1]!.call("head", { id: old.id });
    await meet(...pcs);
    await show(pcs, before);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keeps the post below a second correction made before the first came back (writers %s and %s)", async (first, second) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    const old = await asked(pcs, post);
    const edit = await edits(pcs[1]!, old, "First ticket");
    await says(pcs[1]!, "First answer");
    await copy(pcs[1]!, pcs[0]!);
    await corrects(pcs, edit, false);
    await show(pcs, ["Start", "Hello", "New ticket", "New answer", "Post"]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]].flatMap(([home, laptop]) => [[2, undefined], [0, undefined], [2, "order"], [2, "ask"]].map(([caller, sent]) => [home!, laptop!, caller as number, sent] as const)))("is not hidden by a call on another PC, but a request made there stays (writers %s and %s, on PC %s, sent to the bot: %s)", async (first, second, caller, sent) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second), twoPc("third", MIDDLE)];
    const old = await asked(pcs);
    await edits(pcs[1]!, old, "New ticket");
    await says(pcs[1]!, "New answer");
    await types(pcs[caller]!, "Call", { call: { id: "call", ...sent && { [sent]: true } } });
    await says(pcs[caller]!, "Spoken", sent ? {} : { call: { id: "call", voice: true }, replySource: undefined });
    await meet(...pcs);
    await show(pcs, ["Start", "Hello", "New ticket", "New answer", ...sent ? ["Call", "Spoken"] : []]);
  });

  it.each(orders)("shows only the correction below an earlier one (writers %s and %s, it arrives before its answer: %s)", async (first, second, early) => {
    const pcs = [twoPc("home", first), twoPc("laptop", second)];
    await corrects(pcs, await asked(pcs), early, "First");
    const next = await types(pcs[0]!, "Next ticket");
    await says(pcs[0]!, "Next answer");
    await meet(...pcs);
    await corrects(pcs, next, early, "Last");
    await show(pcs, ["Start", "Hello", "First ticket", "First answer", "Last ticket", "Last answer"]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("stays the version picked after two corrections in a row, with lines from PCs %s and %s below the other one", async (first, last) => {
    const pcs = [twoPc("laptop", MIDDLE), twoPc("home", first), twoPc("third", last)] as const;
    const [laptop, home, third] = pcs;
    for (const pc of pcs) await pc.call("still");
    const sent = new Map<string, number>();
    /** Each packet goes over once, as in live updates. */
    const live = async (from: TwoPc, to: TwoPc, take = Infinity) => {
      const key = `${from.writer} ${to.writer}`;
      const batch = await from.call<LivePacketBatch>("packets", { after: sent.get(key) ?? 0 });
      const packets = batch.packets.slice(0, take);
      if (!packets.length) return;
      sent.set(key, packets.at(-1)!.seq);
      await to.call("ingest", { batch: { ...batch, packets } });
      await to.call("pull");
    };
    const settle = async () => {
      for (let round = 0; round < 6; round++) {
        for (const from of pcs) for (const to of pcs) if (from !== to) await live(from, to);
        for (const pc of pcs) await pc.call("poll");
      }
    };
    await types(home, "Start");
    for (const pc of [third, laptop]) await live(home, pc);
    const old = await types(laptop, "Old ticket");
    await says(laptop, "Old answer");
    await types(home, "Keep ticket");
    await says(home, "Kept");
    const edit = await edits(laptop, old, "First ticket");
    await says(laptop, "First answer");
    await edits(laptop, edit, "New ticket");
    await says(laptop, "New answer");
    await live(laptop, home, 3);
    await settle();
    await laptop.call("head", { id: edit.id });
    await types(third, "Next ticket");
    await says(third, "Next answer");
    await live(laptop, home, 3);
    await settle();
    for (const pc of pcs) expect(texts(await pc.snapshot())).toEqual(expect.arrayContaining(["First ticket", "First answer", "Keep ticket", "Kept", "Next ticket", "Next answer"]));
  });

  it.each([0, 1])("goes back to the earlier version once PC %s picks that", async (picks) => {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const old = await asked(pcs);
    const edit = await corrects(pcs, old, true);
    for (const pc of pcs) {
      const { disk } = await pc.snapshot();
      const [before, now] = [old, edit].map(({ id }) => disk.find((row) => row.id === id)!);
      expect(before!.parentId).toBe(now!.parentId);
    }
    await pcs[picks]!.call("head", { id: old.id });
    await meet(...pcs);
    await show(pcs, ["Start", "Hello", "Old ticket", "Old answer"]);
  });
});