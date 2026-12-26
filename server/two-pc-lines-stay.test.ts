import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { closeTwoPcs, copy, HIGH, LOW, meet, texts, twoPc, type TwoPc } from "./testing/two-pcs.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");

afterEach(closeTwoPcs);

const types = (pc: TwoPc, text: string, at: number, patch: Partial<Message> = {}) => pc.call<Message>("append", { text, at, patch });
const says = (pc: TwoPc, text: string, at: number, patch: Partial<Message> = {}) => pc.call<Message>("append", { role: "bot", text, at, patch: { replySource: "final_answer", ...patch } });
const edits = (pc: TwoPc, row: Message, text = row.text!) => pc.call<Message>("branch", { id: row.id, text });

async function start(...pcs: TwoPc[]): Promise<void> {
  for (const pc of pcs) await pc.call("still");
  await types(pcs[0]!, "Start", T);
  await meet(...pcs);
}

/** Every PC shows `want`, also after a restart. */
async function show(pcs: TwoPc[], want: string[]): Promise<void> {
  for (const pc of pcs) expect(texts(await pc.snapshot())).toEqual(want);
  for (const pc of pcs) await pc.call("restart");
  await meet(...pcs);
  for (const pc of pcs) expect(texts(await pc.snapshot())).toEqual(want);
}

describe("what a bot wrote by itself on a PC that had not seen a message", { timeout: 90_000 }, () => {
  const woken = (pc: TwoPc, at: number) => says(pc, "Woken", at);
  const alarm = async (pc: TwoPc, at: number) => {
    await says(pc, "Alarm", at, { kind: "routine.run", routineRun: { runId: "r", routineId: "a", routineName: "Wake", status: "running", runOn: "maus", scheduledFor: T, wake: true }, replySource: undefined } as Partial<Message>);
    await says(pc, "Woken", at + 1, { replyTurnId: "wake" });
  };

  it.each([
    ["one line", woken, ["Woken"], true],
    ["an alarm card and the answer to it", alarm, ["Alarm", "Woken"], true],
    ["an alarm card and the answer to it, nothing typed there", alarm, ["Alarm", "Woken"], false],
  ] as const)("stays when a third PC corrected the message: %s", async (_name, wakes, lines, typed) => {
    const [home, laptop, third] = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)];
    await start(home, laptop, third);
    const asked = await types(home, "Color?", T + 10_000);
    await says(home, "Blue", T + 20_000);
    await copy(home, third);
    await edits(third, asked, "Shade?");
    await says(third, "Navy", T + 40_000);
    await wakes(laptop, T + 50_000);
    if (typed) {
      await types(laptop, "Number?", T + 70_000);
      await says(laptop, "Seven", T + 80_000);
    }
    await copy(home, laptop);
    await copy(third, laptop);
    await meet(home, laptop, third);
    await show([home, laptop, third], ["Start", "Shade?", "Navy", ...lines, ...typed ? ["Number?", "Seven"] : []]);
  });

  it.each([["the PC that corrected it", true], ["the other PC", false]])("stays with the line typed below it when the message is corrected after both PCs met, joined first by %s", async (_name, looks) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await start(home, laptop);
    const asked = await types(home, "Color?", T + 10);
    await says(home, "Blue", T + 20);
    await alarm(laptop, T + 30);
    await types(laptop, "Number?", T + 40);
    await says(laptop, "Seven", T + 50);
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Color?", "Blue", "Alarm", "Woken", "Number?", "Seven"]);
    await edits(home, asked, "Shade?");
    await says(home, "Navy", Date.now());
    if (looks) await home.call("poll");
    await meet(home, laptop);
    const [corrected, kept] = [["Shade?", "Navy"], ["Alarm", "Woken", "Number?", "Seven"]];
    await show([home, laptop], ["Start", ...looks ? [...kept, ...corrected] : [...corrected, ...kept]]);
  });
});

describe("a question the person had not seen when correcting the one above it", { timeout: 60_000 }, () => {
  it.each([["nothing", false], ["a helper's note from before the PCs met", true]])("stays with its answer, with %s above it", async (_name, noted) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await start(home, laptop);
    const asked = await types(home, "Color?", T + 10);
    if (noted) await says(laptop, "Note", T + 15, { kind: "note", origin: "laptop", replySource: undefined });
    await says(home, "Blue", T + 20);
    await meet(home, laptop);
    await edits(home, asked, "Shade?");
    await types(laptop, "Number?", Date.now());
    await says(laptop, "Seven", Date.now());
    await says(home, "Navy", Date.now());
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Shade?", "Navy", ...noted ? ["Note"] : [], "Number?", "Seven"]);
  });

  it.each([["before", "a", "b"], ["after", "b", "a"]])("takes only its own answer along when a note of the other PC stands inside it, with an id %s the answer's", async (_name, note, answer) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await start(home, laptop);
    await laptop.call("live", { value: true });
    const asked = await types(laptop, "Color?", T + 10);
    await says(laptop, "Looking", T + 20, { replySource: "commentary", replyTurnId: "t1" });
    await says(home, "Note", T + 30, { id: note, kind: "note", origin: "home", replySource: undefined });
    await says(laptop, "Blue", T + 40, { id: answer, replyTurnId: "t1" });
    await laptop.call("live", { value: false });
    await laptop.call("settle");
    await copy(home, laptop);
    expect(texts(await laptop.snapshot())).toEqual(["Start", "Color?", "Looking", "Note", "Blue"]);
    await edits(laptop, asked, "Shade?");
    await says(laptop, "Navy", Date.now(), { replyTurnId: "t2" });
    await meet(laptop, home);
    for (const pc of [home, laptop]) expect(texts(await pc.snapshot()).toSorted()).toEqual(["Navy", "Note", "Shade?", "Start"]);
  });

  it.each([
    ["before the answer's, after the turn's first words", "a", "b", { replySource: "commentary", replyTurnId: "t1" }],
    ["after the answer's, after the turn's first words", "b", "a", { replySource: "commentary", replyTurnId: "t1" }],
    ["before the answer's, after a tool step", "a", "b", { kind: "activity", tool: { name: "Read", ok: true }, replySource: undefined }],
    ["after the answer's, after a tool step", "b", "a", { kind: "activity", tool: { name: "Read", ok: true }, replySource: undefined }],
  ] as Array<[string, string, string, Partial<Message>]>)("leaves no replaced answer below the question above it when a note of the other PC stands inside it, with an id %s", async (_name, note, answer, begun) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const answers = async (text: string, at: number, patch: Partial<Message>, between?: () => Promise<unknown>) => {
      await laptop.call("live", { value: true });
      if (between) await says(laptop, "Looking", at - 20, begun);
      await between?.();
      await says(laptop, text, at, patch);
      await laptop.call("live", { value: false });
      await laptop.call("settle");
    };
    await start(home, laptop);
    await types(home, "Day?", T + 1);
    await says(home, "Monday", T + 2);
    await copy(home, laptop);
    const asked = await types(laptop, "Color?", T + 10);
    await answers("Blue", T + 40, { id: answer, replyTurnId: "t1" }, () => says(home, "Note", T + 30, { id: note, kind: "note", origin: "home", replySource: undefined }));
    await copy(home, laptop);
    await edits(laptop, asked, "Shade?");
    await answers("Navy", Date.now(), { replyTurnId: "t2" });
    await laptop.call("pull");
    await types(laptop, "Number?", Date.now());
    await answers("Seven", Date.now(), { replyTurnId: "t3" });
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Day?", "Monday", "Note", "Shade?", "Navy", "Number?", "Seven"]);
  });

  it("still has its own earlier version beside it", async () => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await start(home, laptop);
    const asked = await types(laptop, "Color?", T + 10);
    await says(laptop, "Blue", T + 20);
    await says(home, "Note", T + 30, { kind: "note", origin: "home", replySource: undefined });
    const size = await types(home, "Size?", T + 40);
    await says(home, "Large", T + 50);
    const width = await edits(home, size, "Width?");
    await says(home, "Wide", Date.now());
    await copy(home, laptop);
    expect(texts(await laptop.snapshot())).toEqual(["Start", "Color?", "Blue", "Note", "Width?", "Wide"]);
    await edits(laptop, asked, "Shade?");
    await says(laptop, "Navy", Date.now());
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      const { disk } = await pc.snapshot();
      const [before, now] = [size, width].map(({ id }) => disk.find((row) => row.id === id)!);
      expect(before!.parentId).toBe(now!.parentId);
    }
    await show([home, laptop], ["Start", "Note", "Width?", "Wide", "Shade?", "Navy"]);
  });

  it("never leaves the PC it was typed on when both had asked before they met", async () => {
    const [home, laptop] = [twoPc("home", HIGH), twoPc("laptop", LOW)];
    await start(home, laptop);
    await laptop.call("live", { value: true });
    await types(laptop, "Size?", T + 10);
    const asked = await types(home, "Color?", T + 20);
    await copy(laptop, home);
    await says(laptop, "Large", T + 30);
    await types(laptop, "Number?", T + 40);
    await says(home, "Blue", T + 50);
    await home.call("pull");
    await copy(home, laptop);
    await edits(home, asked, "Shade?");
    await says(laptop, "Seven", Date.now());
    await laptop.call("live", { value: false });
    await laptop.call("settle");
    await says(home, "Navy", Date.now());
    const all = ["Start", "Size?", "Large", "Shade?", "Navy", "Number?", "Seven"];
    await copy(home, laptop);
    expect(texts(await laptop.snapshot())).toEqual(all);
    await meet(home, laptop);
    await show([home, laptop], all);
  });
});

describe("an answer that is still being written when the other PC's question joins", { timeout: 60_000 }, () => {
  it.each([
    ["a helper's note", { kind: "note", origin: "home" }],
    ["an alarm card", { kind: "routine.run", routineRun: { runId: "r", routineId: "a", routineName: "Wake", status: "running", runOn: "maus", scheduledFor: T, wake: true } }],
  ] as Array<[string, Partial<Message>]>)("stays below its question when %s is the newest row so far", async (_name, between) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await start(home, laptop);
    await home.call("live", { value: true });
    await types(home, "Color?", T + 10);
    await types(laptop, "Number?", T + 20);
    await says(laptop, "Seven", T + 30);
    await says(home, "Looking", T + 7_200_000, { replySource: "commentary", replyTurnId: "t1" });
    await copy(home, laptop);
    await says(home, "Between", T + 7_200_002, { ...between, replySource: undefined });
    await copy(home, laptop);
    await says(home, "Blue", T + 7_200_005, { replyTurnId: "t1" });
    await home.call("live", { value: false });
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Color?", "Looking", "Between", "Blue", "Number?", "Seven"]);
  });
});

describe("two questions typed at the same time", { timeout: 60_000 }, () => {
  it("each keep their own card and the answer typed to it", async () => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const card = (pc: TwoPc, text: string, at: number) => says(pc, text, at, { kind: "options", card: { title: "Q", subtitle: text, options: ["Yes", "No"], askUser: true }, replySource: undefined });
    await start(home, laptop);
    await types(home, "Color?", T + 10);
    await types(laptop, "Number?", T + 20);
    const blue = await card(home, "Blue?", T + 30);
    const seven = await card(laptop, "Seven?", T + 40);
    await types(home, "Yes", T + 50, { answersCard: blue.id });
    await types(laptop, "No", T + 60, { answersCard: seven.id });
    await says(home, "Painted", T + 70);
    await says(laptop, "Eight", T + 80);
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Color?", "Blue?", "Yes", "Painted", "Number?", "Seven?", "No", "Eight"]);
  });

  it.each([["sent again", "Color?"], ["edited", "Shade?"]])("show once when the first was %s before the PCs met and the second is sent again later", async (_name, text) => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    await start(home, laptop);
    const color = await types(home, "Color?", T + 10);
    const number = await types(laptop, "Number?", T + 20);
    await says(home, "Blue", T + 30);
    await says(laptop, "Seven", T + 40);
    await edits(home, color, text);
    await says(home, "Navy", Date.now());
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Number?", "Seven", text, "Navy"]);
    await edits(home, number);
    await says(home, "Eight", Date.now());
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Number?", "Eight", text, "Navy"]);
  });
});
