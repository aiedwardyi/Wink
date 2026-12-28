import { expect, it, vi } from "vitest";
import { settledAsk, settledReplayQuestions } from "./ask-user.ts";
import type { Message } from "./store.ts";

const ask = (id: string, botId = "a", subtitle = id): Message => ({
  id, at: 1, role: "bot", kind: "options", from: { botId, name: botId, color: "teal" },
  card: { title: "Question", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
});
const answer = (answersCard: string): Message => ({
  id: "reply", at: 2, role: "user", kind: "text", text: "Yes", answersCard,
});
const alert = (cardId: string, threadId = "room") => ({ question: { threadId, cardId } });

it("keeps a direct question open after its answer was edited away on the active branch", () => {
  const question = { ...ask("q"), from: undefined, parentId: null };
  const yes: Message = { id: "y", at: 2, parentId: "q", role: "user", kind: "text", text: "Yes" };
  const rows = [question, yes, { ...yes, id: "edit", text: "Decide later" }];
  const closed = (leaf: string) => settledReplayQuestions([alert("q", "direct")], () => rows, () => leaf).get("direct");
  expect(closed("y")).toEqual(new Set(["q"]));
  expect(closed("edit")).toEqual(new Set());
});

it("drops resolved requests and keeps the other approval with the same wording", () => {
  const rows: Message[] = ["one", "two"].map(id => ({
    id, at: 1, role: "bot", kind: "options", card: { title: "Allow?", subtitle: "Run it?", requestId: id, options: ["Allow", "Deny"] },
  }));
  const replay = () => settledReplayQuestions(rows.map(row => alert(row.id)), () => rows).get("room");
  expect(replay()).toEqual(new Set());
  rows[0].card!.answered = "Allow";
  expect(replay()).toEqual(new Set(["one"]));
  rows[1].card!.dismissed = true;
  expect(replay()).toEqual(new Set(["one", "two"]));
});

it("reads a long room once for fourteen missed questions", () => {
  const live = Array.from({ length: 12 }, (_, i) => `live-${i}`);
  const ids = [live[0], "old", "dismissed", ...live.slice(1)];
  const history = Array.from({ length: 4000 }, (_, i): Message => ({
    id: `line-${i}`, at: i, role: "bot", kind: "text", text: "History",
  }));
  const dismissed = ask("dismissed");
  dismissed.card!.dismissed = true;
  const rows = [ask("old"), ...history, dismissed, ...live.map(id => ask(id)), answer("old")];
  const middle = rows[2000];
  const read = vi.fn(() => middle);
  Object.defineProperty(rows, 2000, { get: read });
  settledReplayQuestions([alert("old")], () => rows);
  const single = read.mock.calls.length;
  read.mockClear();
  const messagesFor = vi.fn(() => rows);
  const settled = settledReplayQuestions(ids.map(id => alert(id)), messagesFor);
  expect(ids.filter(id => !settled.get("room")?.has(id))).toEqual(live);
  expect(messagesFor).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(single);
});

it("keeps sibling answers, room members and identical IDs in different threads separate", () => {
  const first = ask("first");
  const second = { ...ask("second", "b", "first"), parentId: first.id };
  const sibling = { ...answer(second.id), parentId: first.id };
  const peer: Message = { ...answer(first.id), id: "peer", author: { kind: "person", id: "p", name: "Peer" } };
  const rows = [first, second, sibling, peer];
  const frames = [alert("first"), alert("first", "other"), alert("second"), alert("missing"), alert("first")];
  const messagesFor = vi.fn((thread: string) => thread === "room" ? rows : [ask("first"), answer("first")]);
  const settled = settledReplayQuestions([...frames, {}, { question: { threadId: "legacy" } }], messagesFor);
  expect(messagesFor.mock.calls.map(([thread]) => thread)).toEqual(["room", "other"]);
  const shown = frames.filter(({ question: q }) => !settled.get(q.threadId)?.has(q.cardId));
  expect(shown).toEqual([alert("first"), alert("missing"), alert("first")]);
  expect(shown).toEqual(frames.filter(({ question: q }) => !settledAsk(messagesFor(q.threadId), q.cardId)));
});

it("recomputes settlement after replies, edits, deletion and dismissal on the same array", () => {
  const rows = [ask("one"), ask("two")];
  const resume = () => settledReplayQuestions([alert("one"), alert("two")], () => rows).get("room");
  expect(resume()).toEqual(new Set());
  rows.push(answer("one"));
  expect(resume()).toEqual(new Set(["one"]));
  rows[2].answersCard = "two";
  expect(resume()).toEqual(new Set(["two"]));
  rows.pop();
  expect(resume()).toEqual(new Set());
  rows[0].card!.dismissed = true;
  expect(resume()).toEqual(new Set(["one"]));
});
