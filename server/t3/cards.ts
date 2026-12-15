import type { ServerResponse } from "node:http";
import type { Store } from "../store.ts";
import { askUserCardPatchSchema, settledAsk } from "../ask-user.ts";
import { resolvePeerComms, type ApprovalBus } from "../peer-approval.ts";
import { serviceRequest } from "../../shared/chat-cards.ts";

type Routine = (res: ServerResponse, args: { botId: string; botName: string; threadId: string; requestId: string; behavior: string }) => boolean;
const unavailable = () => Object.assign(new Error("Approval unavailable"), { status: 409 });

export function chatCards(store: Store, approvalBus: ApprovalBus, routine: Routine) {
  return {
    respondCard(res: ServerResponse, threadId: string, requestId: string, behavior: string) {
      const bot = store.botByThread(threadId);
      const row = store.messagesFor(threadId).find(item => item.card?.requestId === requestId);
      const card = row?.card;
      if (!card || !serviceRequest(card)) return;
      if (!bot || card.answered || card.dismissed || !["allow", "deny"].includes(behavior)) throw unavailable();
      if (card.routineRequest) {
        if (!routine(res, { botId: bot.id, botName: bot.name, threadId, requestId, behavior })) throw unavailable();
      } else if (!resolvePeerComms(approvalBus, requestId, behavior)) throw unavailable();
      return { ok: true, outcome: behavior === "allow" ? "allowed-once" : "rejected" };
    },
    answerCard(threadId: string, id: string, answer: string) {
      const { answered } = askUserCardPatchSchema.parse({ answered: answer });
      const path = store.activePath(threadId);
      const row = path.find(item => item.id === id);
      if (!row?.card?.askUser || row.card.answered || row.card.dismissed || settledAsk(path, id) ||
          !answered?.trim()) throw unavailable();
      return () => {
        const current = store.row(threadId, id);
        if (current?.card?.askUser && !current.card.answered && !current.card.dismissed) {
          store.patchRow(threadId, id, { card: { ...current.card, answered } });
        }
      };
    },
  };
}
