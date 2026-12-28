import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";
import { arrives, closeTwoPcs, edits, HIGH, LOW, texts, twoPc, type TwoPc } from "./testing/two-pcs.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");
const LATER = Date.parse("2026-12-24T12:00:00Z");

afterEach(closeTwoPcs);

const types = (pc: TwoPc, text: string, at: number, patch: Partial<Message> = {}) => pc.call<Message>("append", { text, at, patch });
const says = (pc: TwoPc, text: string, at: number, patch: Partial<Message> = {}) => pc.call<Message>("append", { role: "bot", text, at, patch: { replySource: "final_answer", ...patch } });

async function meet(pcs: TwoPc[], rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round++) for (const pc of pcs) {
    await pc.call("flush");
    for (const other of pcs) if (other !== pc) {
      arrives(pc, other);
      await other.call("poll");
    }
  }
}

/** Every PC shows `want`, also after a restart. */
async function show(pcs: TwoPc[], want: string[]): Promise<void> {
  for (const again of [false, true]) {
    if (again) {
      for (const pc of pcs) await pc.call("restart");
      await meet(pcs);
    }
    for (const pc of pcs) expect(texts(await pc.snapshot()).filter(Boolean)).toEqual(want);
  }
}

/** What `from` has written reaches `to` at once, also while either of them is busy. */
async function copy(from: TwoPc, to: TwoPc): Promise<void> {
  await to.call("ingest", { batch: await from.call<LivePacketBatch>("packets") });
  await to.call("pull");
}

async function start(...pcs: TwoPc[]): Promise<void> {
  for (const pc of pcs) await pc.call("still");
  await types(pcs[0]!, "Start", T);
  await meet(pcs);
}

const two = () => [twoPc("home", LOW), twoPc("laptop", HIGH)] as const;

describe("a question typed beside another one on a second PC", { timeout: 90_000 }, () => {
  it.each(["here", "on an earlier version", "before a reaction"])("keeps the send position with a question moved %s", async (where) => {
    const [home, laptop] = two();
    await start(home, laptop);
    const sentAfterId = (await home.snapshot()).leaf;
    const send = { sentAfterId, sendSeq: 1 };
    await types(home, "Color?", T + 10, { ...send, sendId: "color" });
    const blue = await says(home, "Blue", T + 30);
    const other = where === "here" ? laptop : home;
    if (other === home) await home.call("import", { leaf: sentAfterId });
    const number = await types(other, "Number?", T + 20, { ...send, sendId: "number" });
    await says(other, "Seven", T + 40);
    if (other === home) await home.call("patch", { id: number.id, patch: { parentId: blue.id } });
    if (where === "before a reaction") await home.call("patch", { id: number.id, patch: { reactions: [{ emoji: "ok", by: "user" }] } });
    await meet([home, laptop]);
    for (const pc of [home, laptop]) {
      const snapshot = await pc.snapshot();
      expect(texts(snapshot)).toEqual(["Start", "Color?", "Blue", "Number?", "Seven"]);
      expect(snapshot.rows.find(row => row.id === number.id)).toMatchObject({ parentId: blue.id, sentAfterId: blue.id });
      if (where === "before a reaction") expect(snapshot.rows.find(row => row.id === number.id)?.reactions).toEqual([{ emoji: "ok", by: "user" }]);
    }
  });

  it.each(["home", "laptop"] as const)("stays when the other one is edited or sent again on %s, also while that PC is alone", async (writer) => {
    for (const which of ["color", "number"] as const) for (const text of ["Edited?", undefined]) {
      const [home, laptop] = two();
      await start(home, laptop);
      const asked = { color: await types(home, "Color?", T + 10), number: await types(laptop, "Number?", T + 20) };
      await says(home, "Blue", T + 30);
      await says(laptop, "Seven", T + 40);
      await meet([home, laptop]);
      const pc = writer === "home" ? home : laptop;
      const again = await edits(pc, asked[which], text);
      await says(pc, "New answer", Date.now());
      const want = which === "color" ? ["Start", "Number?", "Seven", again.text!, "New answer"] : ["Start", "Color?", "Blue", again.text!, "New answer"];
      await pc.call("poll");
      await show([pc], want);
      await meet([home, laptop]);
      await show([home, laptop], want);
      await closeTwoPcs();
    }
  });

  it.each([false, true])("keeps an answer that comes in after both questions met with its own question, its first part there before: %s", async (partial) => {
    const [home, laptop] = two();
    await start(home, laptop);
    await types(home, "Color?", T + 10);
    if (partial) await says(home, "Checking", T + 15, { replySource: "commentary" });
    await types(laptop, "Number?", T + 20);
    await says(laptop, "Seven", T + 30);
    await home.call("flush");
    arrives(home, laptop);
    await laptop.call("poll");
    await laptop.call("flush");
    await says(home, "Blue", T + 40);
    await meet([home, laptop]);
    await show([home, laptop], ["Start", "Color?", ...(partial ? ["Checking"] : []), "Blue", "Number?", "Seven"]);
  });

  it.each(["on arrival", "on reopening", "before the delete reaches home"])("joins both later turns after a reply outlives a delete, %s", async (when) => {
    const [home, laptop] = two();
    await start(home, laptop);
    await laptop.call("create");
    await laptop.call("delete");
    await says(home, "Reply", T + 10);
    if (when === "before the delete reaches home") {
      await home.call("flush");
      arrives(home, laptop);
      await laptop.call("poll");
    } else await meet([home, laptop]);
    for (const pc of [home, laptop]) expect(texts(await pc.snapshot())).toEqual(["Start", "Reply"]);
    await types(laptop, "Color?", T + 20);
    await types(home, "Number?", T + 30);
    await says(laptop, "Blue", T + 40);
    await says(home, "Seven", T + 50);
    const want = ["Start", "Reply", "Color?", "Blue", "Number?", "Seven"];
    if (when === "on reopening") {
      await home.call("flush");
      arrives(home, laptop);
      await laptop.call("consumeForkByWriter");
      const split = await laptop.snapshot();
      expect(split.rows).toHaveLength(6);
      expect(texts(split)).toHaveLength(4);
      await laptop.call("restart");
      await laptop.call("pull");
      expect(texts(await laptop.snapshot())).toEqual(want);
    }
    await meet([home, laptop]);
    await show([home, laptop], want);
    await home.call("create");
    await home.call("delete");
    await meet([home, laptop]);
    for (const pc of [home, laptop]) expect((await pc.snapshot()).disk).toEqual([]);
  });

  it("keeps three late answers with their questions on three PCs", async () => {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)];
    await start(...pcs);
    for (const [i, pc] of pcs.entries()) {
      await pc.call("live", { value: true });
      await types(pc, "Q" + i, T + 10 + i);
    }
    for (const [at, i] of [1, 2, 0].entries()) {
      for (const from of pcs) for (const to of pcs) if (from !== to) await copy(from, to);
      await says(pcs[i]!, "A" + i, T + 40 + at);
      await pcs[i]!.call("live", { value: false });
      await meet(pcs, 1);
    }
    await meet(pcs);
    await show(pcs, ["Start", "Q0", "A0", "Q1", "A1", "Q2", "A2"]);
  });

  it.each([
    ["a helper note", (pc: TwoPc) => says(pc, "Between", T + 25, { kind: "note", origin: "home", replySource: undefined })],
    ["an alarm card", (pc: TwoPc) => says(pc, "Between", T + 25, { kind: "routine.run", routineRun: { runId: "r", routineId: "a", routineName: "Wake", status: "running", runOn: "maus", scheduledFor: T, wake: true }, replySource: undefined } as Partial<Message>)],
    ["a line spoken on a call", (pc: TwoPc) => types(pc, "Between", T + 25, { call: { id: "c" } } as Partial<Message>)],
  ])("does not get between a question and its answer when %s stands there", async (_name, between) => {
    const [home, laptop] = two();
    await start(home, laptop);
    await types(home, "Color?", T + 10);
    await types(laptop, "Number?", T + 20);
    await between(home);
    await says(home, "Blue", T + 30);
    await says(laptop, "Seven", T + 40);
    await meet([home, laptop]);
    await show([home, laptop], ["Start", "Color?", "Between", "Blue", "Number?", "Seven"]);
  });

  it("stands by time among what a bot wrote by itself after the answer", async () => {
    const [home, laptop] = two();
    await start(home, laptop);
    await types(home, "Color?", T + 10);
    await says(home, "Blue", T + 20, { replyTurnId: "one" });
    await says(home, "Note", T + 30, { kind: "note", origin: "home", replySource: undefined });
    await says(home, "Woken", LATER, { replyTurnId: "two" });
    await types(laptop, "Number?", T + 60);
    await says(laptop, "Seven", T + 70);
    await meet([home, laptop]);
    await show([home, laptop], ["Start", "Color?", "Blue", "Note", "Number?", "Seven", "Woken"]);
  });

  it.each(["Edited?", "Number?"])("is not undone by an answer to its first version that went on on the other PC: %s", async (text) => {
    const [home, laptop] = two();
    await start(home, laptop);
    await types(home, "Color?", T + 10);
    const number = await types(laptop, "Number?", T + 20);
    await says(home, "Blue", T + 30);
    await says(laptop, "Counting", T + 32, { replySource: "commentary" });
    await meet([home, laptop]);
    await edits(home, number, text);
    await says(home, "New answer", Date.now());
    await says(laptop, "Seven", Date.now());
    await meet([home, laptop]);
    await show([home, laptop], ["Start", "Color?", "Blue", text, "New answer"]);
  });
});
