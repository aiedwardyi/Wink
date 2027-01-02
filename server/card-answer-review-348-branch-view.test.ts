import { expect, it, vi } from "vitest";
import { answerText } from "../shared/open-question.ts";
import { settledAsk } from "./ask-user.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { Store, type Message } from "./store.ts";

type Chat = { messages: Message[]; activeLeafId: string | null };
const { askUserStatus, canAnswerBotCard, pinnedQuestion } = await vi.importActual<{
  askUserStatus(messages: Message[], message: Message): unknown;
  canAnswerBotCard(chat: Chat, id: string): boolean;
  pinnedQuestion(chat: Chat): Message | null;
}>("../src/lib/open-question.ts");

const question = (subtitle: string): Pick<Message, "role" | "kind" | "card"> => ({
  role: "bot", kind: "options", card: { title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
});

it("checks a tap on the active branch without replaying the shared history for every old edit", () => {
  // Count visits instead of timing the send. A side question used to trigger
  // a walk from every tip back to the root before the choice could appear.
  let visits = 0;
  const root: Message = {
    id: "root", at: 1, role: "bot", text: "Earlier reply",
    get kind(): "text" { visits++; return "text"; },
  };
  const side = { ...question("Old question?"), id: "old", at: 2, parentId: root.id };
  const current = { ...question("Separate user?"), id: "current", at: 3, parentId: root.id };
  const path = [root, current];
  const check = (count: number) => {
    const edits: Message[] = Array.from({ length: count }, (_, i) => ({
      id: `edit-${i}`, at: i + 4, role: "user", kind: "text", parentId: side.id, text: "Yes",
    }));
    visits = 0;
    expect(settledAsk([root, side, ...edits, current], current.id, path)).toBeNull();
    return visits;
  };
  const baseline = check(1);
  expect(check(40)).toBe(baseline);

  // A tap on the side question itself still needs its own answer.
  const answer: Message = { id: "answer", at: 4, role: "user", kind: "text", parentId: side.id, text: "Yes", answersCard: side.id };
  expect(settledAsk([root, side, current, answer], side.id, path)?.answer).toBe(answer);
});

it("shows the chosen lunch edit and restores an unanswered dinner after switching back", () => {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const { threadId } = store.createBot({}, { seedMessages: false });
  const all = () => store.messagesFor(threadId);
  const path = () => store.activePath(threadId);
  const view = () => ({
    activeLeafId: store.activeLeaf(threadId), messages: JSON.parse(JSON.stringify(all())) as Message[],
  });
  const lunch = store.appendMessage(threadId, question("Book lunch?"));
  const dinner = store.appendMessage(threadId, question("Book dinner?"));
  const tap = (q: Message, choice: string) => {
    const text = answerText(all(), q, choice);
    const row = store.appendMessage(threadId, { role: "user", kind: "text", text, answersCard: q.id });
    store.patchMessage(threadId, q.id, { card: { ...q.card!, answered: choice } });
    return row;
  };
  const original = tap(lunch, "Yes");
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "Lunch booked." });
  expect(pinnedQuestion(view())?.id).toBe(dinner.id);

  const edit = store.branchMessage(threadId, original.id, "No")!;
  expect(composeUserTurnPrompt(edit.text!, { messages: path(), userMessage: edit })).toBe("Re: “Book lunch?”\nNo");
  expect(settledAsk(all(), lunch.id, path())?.message.card?.answered).toBe("No");
  const edited = view();
  expect.soft(askUserStatus(edited.messages, edited.messages[0]!)).toEqual({ state: "answered", reply: "No" });
  expect(pinnedQuestion(edited)?.id).toBe(dinner.id);
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "Lunch cancelled." });
  const second = tap(dinner, "No");
  expect(settledAsk(all(), dinner.id, path())?.answer?.id).toBe(second.id);

  store.setActiveLeaf(threadId, original.id);
  expect(path().some(row => row.id === second.id)).toBe(false);
  expect(settledAsk(all(), lunch.id, path())?.message.card?.answered).toBe("Yes");
  expect(settledAsk(all(), dinner.id, path())).toBeNull();
  const restored = view();
  expect.soft(pinnedQuestion(restored)?.id).toBe(dinner.id);
  expect(canAnswerBotCard(restored, dinner.id)).toBe(true);
});
