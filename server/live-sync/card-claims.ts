import { ANSWERED_IN_CHAT, isAskUserCard } from "../../shared/open-question.ts";
import { choiceLabel, settledAsk } from "../ask-user.ts";
import { KeyedTurns } from "../send-idempotency.ts";
import { queuedCardAnswer } from "../steer-queue.ts";
import type { Message, Store } from "../store.ts";
import type { LiveCardFrame } from "./protocol.ts";

type Choice = Extract<LiveCardFrame, { kind: "card.reply" }>["choice"];
type Send = (peer: string, frame: LiveCardFrame) => boolean;
type Claim = {
  seq: number;
  waiting: Map<string, (choice?: Choice) => void>;
  deferred: Map<string, () => void>;
};

export type CardClaims = ReturnType<typeof createCardClaims>;

// Only the option number crosses the feed. The losing window already has the question.
function choiceFor(store: Store, threadId: string, cardId: string): Choice {
  const row = store.row(threadId, cardId);
  if (!row || !isAskUserCard(row)) return;
  const card = row.card!;
  if (card.dismissed) return "dismissed";
  const bot = store.botByThread(threadId);
  const held = bot && queuedCardAnswer(bot.id, threadId, cardId);
  const answered = card.answered ?? held?.answered ?? settledAsk(store.messagesFor(threadId), cardId)?.message.card?.answered;
  if (!answered) return;
  const index = card.options.findIndex(option => choiceLabel(option) === answered);
  return index < 0 ? "answered" : index;
}

export function createCardClaims(store: Store, deviceId: () => string, connected: () => string[], send: Send, eligible: (threadId: string) => boolean) {
  const active = new Map<string, Claim>();
  const shared = (threadId: string) => store.groupByThread(threadId) || eligible(threadId);
  let clock = 0;

  function receive(frame: LiveCardFrame) {
    const { source, threadId, cardId, seq } = frame;
    const local = active.get(`${threadId}:${cardId}`);
    if (frame.kind === "card.reply") {
      if (local?.seq === seq) local.waiting.get(source)?.(frame.choice);
      return;
    }
    // A later tap must sort after every request this PC has granted, even when its device id sorts first.
    clock = Math.max(clock, seq);
    const reply = () => send(source, {
      v: 1, kind: "card.reply", source: deviceId(), threadId, cardId, seq, choice: shared(threadId) ? choiceFor(store, threadId, cardId) : undefined,
    });
    if (local && (local.seq < seq || (local.seq === seq && deviceId() < source))) local.deferred.set(source, reply);
    else reply();
  }

  function disconnected(peer: string) {
    for (const claim of active.values()) {
      claim.waiting.get(peer)?.();
      claim.deferred.delete(peer);
    }
  }

  async function run<T>(threadId: string, cardId: string, work: (settled?: Message) => Promise<T>): Promise<T> {
    const peers = connected();
    const key = `${threadId}:${cardId}`;
    const claim: Claim = { seq: ++clock, waiting: new Map(), deferred: new Map() };
    active.set(key, claim);
    try {
      if (!peers.length || !shared(threadId) || !store.row(threadId, cardId)?.card?.askUser) return await work();
      const replies = await Promise.all(peers.map(peer => new Promise<Choice>(resolve => {
        claim.waiting.set(peer, resolve);
        if (!send(peer, { v: 1, kind: "card.claim", source: deviceId(), threadId, cardId, seq: claim.seq })) resolve(undefined);
      })));
      const choice = replies.find(reply => reply !== undefined);
      if (choice === undefined) return await work();
      const asked = store.row(threadId, cardId);
      if (!asked?.card) return await work();
      const card = { ...asked.card };
      if (choice === "dismissed") card.dismissed = true;
      else card.answered = choice === "answered" ? ANSWERED_IN_CHAT : choiceLabel(card.options[choice] ?? ANSWERED_IN_CHAT);
      return await work({ ...asked, card });
    } finally {
      active.delete(key);
      for (const reply of claim.deferred.values()) reply();
    }
  }

  return { receive, disconnected, run };
}

export function createCardAnswers(claims?: CardClaims) {
  const local = new KeyedTurns();
  return {
    run: local.run.bind(local),
    answer<T>(threadId: string, cardId: string | undefined, work: (settled?: Message) => Promise<T>) {
      if (!cardId) return work();
      return local.run(`${threadId}:${cardId}`, () => claims ? claims.run(threadId, cardId, work) : work());
    },
  };
}
