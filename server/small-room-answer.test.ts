import { expect, it } from "vitest";
import { planCompaction } from "./context-compaction.ts";
import { fitRoom, type StartText } from "./fit-room.ts";
import type { Message } from "./store.ts";
import { REPLY_MARKER, replayLine } from "./turn-context.ts";

let at = 1;
const row = (id: string, patch: Partial<Message>): Message => ({ id, at: at++, role: "bot", kind: "text", text: "", ...patch } as Message);
const typed = (id: string, text: string) => row(id, { role: "user", text });
const answer = (id: string, text: string, patch: Partial<Message> = {}) => row(id, { text, engine: "glimmerAgent", turnStart: "typed", replySource: "final_answer", ...patch });
const tool = (id: string) => row(id, { kind: "activity", tool: { name: "Read", ok: true } });
const plan = (messages: Message[], contextWindow = 100_000) => {
  const made = planCompaction({ messages, contextWindow });
  if (!("transcript" in made)) throw new Error(made.status);
  return made.transcript;
};
const NEW = "And who brings the cake?";
const send = (messages: Message[], change: Partial<StartText> = {}) => {
  const transcript = plan(messages);
  const history = () => transcript.map((line) => ({ ...line, text: replayLine(line, "glimmerAgent", "jennova"), ...(line.withoutQuote && { withoutQuote: replayLine({ ...line, text: line.withoutQuote }, "glimmerAgent", "jennova") }) }));
  const text = ["[The conversation so far:]", history().map((line) => line.text).join("\n"), REPLY_MARKER, NEW].join("\n\n");
  return fitRoom({ window: 16_384, ownTools: true, system: "S".repeat(14_000), text, prompt: NEW, history: history as StartText["history"], files: "", record: [], ...change });
};

it("keeps the last question when the last answer is long (one tool call in the chat)", () => {
  const messages = [
    typed("u1", "The party is on Saturday at four, for twelve children."), answer("b1", "Noted."), tool("t1"),
    typed("u2", "Write the whole plan for it, with games."), answer("b2", "The plan. " + "Game: run to the tree and back, then sit down and drink. ".repeat(260) + "The end: cake at six."),
  ];
  const { text } = send(messages);
  expect(text).toContain("Write the whole plan for it, with games.");
  expect(text).toContain("Assistant: The plan. Game: run to the tree");
});

it("keeps something of the chat when the last request got many answers while the bot worked", () => {
  const messages = [
    typed("u1", "The party is on Saturday at four, for twelve children."), answer("b1", "Noted."),
    typed("u2", "Write the whole plan for it, with games."),
    ...Array.from({ length: 30 }, (_, i) => [tool("t" + i), answer("c" + i, `Part ${i}: ` + "Game: run to the tree and back, then sit down. ".repeat(12), { replySource: "commentary" })]).flat(),
    answer("b2", "All parts stand in plan.md, cake at six."),
  ];
  const { text } = send(messages);
  expect(text).toContain("Write the whole plan for it, with games.");
  expect(text).toContain("All parts stand in plan.md, cake at six.");
});
