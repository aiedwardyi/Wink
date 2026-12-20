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
