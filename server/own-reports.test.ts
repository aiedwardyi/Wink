import { expect, it } from "vitest";
import { planCompaction } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { tidyNote, tidyRoom } from "./tidy-note.ts";

let at = 1;
const row = (id: string, patch: Partial<Message>): Message => ({ id, at: at++, role: "bot", kind: "text", text: "", ...patch } as Message);
const typed = (id: string, text: string) => row(id, { role: "user", text });
const answer = (id: string, text: string, patch: Partial<Message> = {}) => row(id, { text, engine: "claudeAgent", turnStart: "typed", replySource: "final_answer", ...patch });
const note = (id: string, text: string) => row(id, { kind: "note", text: `[pane worker] ${text}` });
const prepared = (messages: Message[]) => {
  const plan = planCompaction({ messages, contextWindow: 1_000_000 });
  if (!("transcript" in plan)) throw new Error(plan.status);
  return plan.transcript;
};
const told = (messages: Message[], room: number) => tidyNote({ transcript: prepared(messages), summarized: false, room, driverKind: "claudeAgent", model: "opus" }).join("\n");
const old = (n: number, words = 60) => Array.from({ length: n }, (_, i) => [
  typed("q" + i, `Old question ${i}? ` + "word ".repeat(words)), answer("a" + i, `Old answer ${i}. ` + "word ".repeat(words * 2)),
]).flat();
const room = tidyRoom({ first: 45_000, last: 160_000 }, undefined, 167_000);

it("keeps the bot's own newest report, said in a turn a helper woke, and the line that answers it", () => {
  const messages = [
    ...old(400),
    typed("u1", "Compare the three offers with your helpers and tell me."), answer("b1", "On it, three helpers are reading them."),
    note("n1", "Offer files read. " + "x".repeat(300)),
    answer("b2", "Done. Offer A is 100, offer B is 200, offer C is 300 a month. I would take B. Shall I book it for Monday? " + "Reason. ".repeat(60), { turnStart: "note" }),
    typed("u2", "Yes, book that one."), answer("b3", "Booked."),
  ];
  const text = told(messages, room);
  expect(text).toContain("Yes, book that one.");
  expect(text).toContain("I would take B. Shall I book it for Monday?");
});

it("keeps what the bot said last night in turns its helpers woke", () => {
  const messages = [
    ...old(400),
    typed("u1", "Build the shop tonight, your helpers can do it."), answer("b1", "Starting now."),
    ...Array.from({ length: 12 }, (_, i) => [note("n" + i, `Step ${i} ready. ` + "x".repeat(300)), answer("r" + i, `Step ${i} is in: ` + "detail ".repeat(60) + `Next is step ${i + 1}.`, { turnStart: "note" })]).flat(),
  ];
  const text = told(messages, room);
  const kept = [...text.matchAll(/Step (\d+) is in/g)].map(([, n]) => Number(n));
  expect(kept).toContain(11);
});

it("keeps this morning's briefing an alarm gave, when the person asks on about it", () => {
  const messages = [
    ...old(400),
    row("al", { role: "bot", kind: "routine.run", routineRun: { routineName: "Morning news", status: "completed", runOn: "local", instruction: "Give me five news lines" } } as unknown as Partial<Message>),
    answer("br", "1. Rates stay. 2. The bridge opens on Friday. 3. Rain until Sunday. 4. Trains strike on Tuesday. 5. New park. " + "More. ".repeat(80), { turnStart: "alarm" }),
    typed("u2", "Tell me more about the fourth one."), answer("b3", "The strike runs from six to noon."),
  ];
  const text = told(messages, room);
  expect(text).toContain("Tell me more about the fourth one.");
  expect(text).toContain("Trains strike on Tuesday");
});

it("does not give a request without its answer when the person wrote into a turn another bot had started", () => {
  const from = { botId: "p", name: "Lilac", color: "blue" };
  const comm = { groupId: "g", withBotId: "p", withName: "Lilac", withColor: "blue" };
  const messages = [
    ...old(400),
    row("p1", { role: "user", text: "Which invoice is open? " + "x ".repeat(100), from, comm } as Partial<Message>),
    answer("pb", "Number 7 is open.", { comm: { ...comm, peer: "reply" } as Message["comm"], replyTurnId: "t1", turnStart: undefined }),
    { ...typed("u1", "Pay invoice 7 now."), steered: true } as Message,
    answer("b1", "Paid invoice 7 at 09:12, receipt 5531. " + "Line. ".repeat(80), { replyTurnId: "t1", turnStart: "typed" }),
    typed("u2", "Thanks."), answer("b2", "Any time.", { replyTurnId: "t2" }),
  ];
  const text = told(messages, room);
  expect(text).toContain("Pay invoice 7 now.");
  expect(text).toContain("Paid invoice 7 at 09:12");
});
