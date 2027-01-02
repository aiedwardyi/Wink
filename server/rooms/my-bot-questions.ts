// What this PC's bots asked their owner while they worked in a group another PC keeps: only this PC reads and answers it, the group is never told.
import { settledAsk } from "../ask-user.ts";
import type { createCardAnswers } from "../live-sync/card-claims.ts";
import { linkedAnswerText } from "../replies.ts";
import type { Store } from "../store.ts";
import { answerText, isAskUserCard } from "../../shared/open-question.ts";
import { openAsks, type QuestionReply } from "./door.ts";
import { myRoomBots } from "./joined.ts";
import type { MyRoomBotTurns } from "./my-room-bots.ts";

type Rows = Pick<Store, "messagesFor">;

export function ownBotQuestions(store: Rows, roomId: string, turns: MyRoomBotTurns) {
  return myRoomBots(roomId).flatMap(({ id, threadId }) => (threadId ? openAsks(threadId, () => store.messagesFor(threadId)) : []).flatMap((row) =>
    isAskUserCard(row) && row.joinedAsk && turns.canAnswer(roomId, row.joinedAsk)
      ? [{ id: row.id, botId: id, at: row.at, text: row.card!.subtitle ?? "", options: row.card!.options, ...(row.card!.details ? { details: row.card!.details } : {}), askId: row.joinedAsk, own: true as const }]
      : []));
}

/** Whether my answer was taken; undefined when none of my bots asked this. */
export async function settleOwnBotQuestion(
  deps: { store: Rows & Pick<Store, "appendMessage" | "patchMessage">; answerCard: ReturnType<typeof createCardAnswers>["answer"]; turns: MyRoomBotTurns },
  roomId: string, cardId: string, reply: QuestionReply,
): Promise<boolean | undefined> {
  const { store } = deps;
  const find = () => {
    for (const { id, threadId } of myRoomBots(roomId)) {
      const rows = threadId ? store.messagesFor(threadId) : [];
      const card = rows.find((row) => row.id === cardId && isAskUserCard(row));
      if (threadId && card?.joinedAsk) return { id, threadId, rows, card, line: card.joinedAsk };
    }
  };
  const asked = find();
  if (!asked) return undefined;
  const choice = "choice" in reply ? reply.choice : undefined;
  if (choice !== undefined && !choice.trim()) return false;
  return deps.answerCard(asked.threadId, cardId, choice, async (settled) => {
    const now = find();
    if (!now || settled || settledAsk(now.rows, cardId) || !deps.turns.canAnswer(roomId, now.line)) return false;
    if (choice === undefined) return Boolean(store.patchMessage(now.threadId, cardId, { card: { ...now.card.card!, dismissed: true } }));
    const said = linkedAnswerText(now.rows, now.rows.length, cardId, choice);
    store.appendMessage(now.threadId, { role: "user", kind: "text", text: answerText(now.rows, now.card, choice), answersCard: cardId });
    deps.turns.answer(roomId, now.id, now.line, said, cardId);
    return true;
  });
}
