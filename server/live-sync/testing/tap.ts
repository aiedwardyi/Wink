import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

import { createBotChatRoutes } from "../../bot-chat-routes.ts";
import { createGroupRoutes } from "../../group-routes.ts";
import { SendSequencer } from "../../send-idempotency.ts";
import type { BotRecord, Message, Store } from "../../store.ts";
import type { LiveSyncWire } from "../wire.ts";
import type { PeerNodeCallArgs } from "./peer-node.ts";

type ChatDeps = Parameters<typeof createBotChatRoutes>[0];
type GroupDeps = Parameters<typeof createGroupRoutes>[0];

export async function tap(store: Store, bot: BotRecord, wire: LiveSyncWire | null, args: PeerNodeCallArgs, pause: () => Promise<void>) {
  const { id: cardId, threadId, group, text } = args;
  let starts = 0;
  const dispatch = (answer: string, answersCard?: string) => {
    starts++;
    return store.appendMessage(threadId!, { role: "user", kind: "text", text: answer, answersCard });
  };
  const noop = () => {};
  const deps: Partial<ChatDeps & GroupDeps> = {
    store, cardClaims: wire?.cardClaims, sendSequencer: new SendSequencer(), clientMessage: (message: Message) => message,
    botHasActiveTurn: () => false,
    clearUnattended: noop, resumePaneWakes: noop, paneNoteTurnThreads: new Set(),
    groupIsWorking: () => false, noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined, markChatLatency: noop,
    startTurn: async (_bot, answer, opts) => {
      if (!args.holdAfterWrite) await pause();
      const message = dispatch(answer, opts?.answersCard);
      if (args.holdAfterWrite) await pause();
      return { message };
    },
    startGroupTurn: (_group: string, answer: string, _reply?: Message, _send?: string, _asker?: string, card?: string) => dispatch(answer, card),
  };
  Object.assign(deps, {
    cfg: {}, threadSyncGate: { enabled: false },
    instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer: async () => true } }),
  });
  const req = new IncomingMessage(new Socket());
  req.push(Buffer.from(JSON.stringify({ threadId, cardId, text, answered: cardId && text })));
  req.push(null);
  const res = new ServerResponse(req);
  let response: Message | undefined;
  res.end = (body?: string | (() => void)) => {
    response = JSON.parse(String(body)).message;
    return res;
  };
  // SAFETY: only the message routes run with these dispatch counters.
  const route = group
    ? createGroupRoutes(deps as GroupDeps).postMessage
    : createBotChatRoutes(deps as ChatDeps).send;
  await route(req, res, ["", group ? "group" : bot.id]);
  const card = res.statusCode === 409 ? response : cardId ? store.row(threadId!, cardId) : undefined;
  return { starts, status: res.statusCode, answered: card?.card?.answered };
}
