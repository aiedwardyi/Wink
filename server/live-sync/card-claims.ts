import { ANSWERED_IN_CHAT, isAskUserCard, shownAnswer } from "../../shared/open-question.ts";
import { choiceLabel, settledAsk } from "../ask-user.ts";
import { KeyedTurns } from "../send-idempotency.ts";
import { answerLines } from "../open-cards.ts";
import { queuedCardAnswer } from "../steer-queue.ts";
import type { Message, Store } from "../store.ts";
import type { LiveCardFrame } from "./protocol.ts";

type Choice = Extract<LiveCardFrame, { kind: "card.reply" }>["choice"];
type Send = (peer: string, frame: LiveCardFrame) => boolean;
type Claim = {
  seq: number;
  sending?: boolean;
  choice?: Choice;
  pending: Set<string>;
  waiting: Map<string, (choice?: Choice) => void>;
  deferred: Map<string, () => void>;
};

const CLAIM_DEADLINE_MS = 75;

export type CardClaims = ReturnType<typeof createCardClaims>;

/** In a chat not loaded, whether every line behind a card's answer is still on the path; an edit can take one off it. */
function answeredHere(store: Store, threadId: string, cardId: string, answeredBy?: string) {
  const ids = answerLines(threadId, cardId).map((line) => line.id);
  if (answeredBy) ids.push(answeredBy);
  const shown = store.onActivePath(threadId, ids);
  return ids.every((id) => shown.has(id));
}

// Only the option number crosses the feed. The losing window already has the question.
function choiceFor(store: Store, threadId: string, cardId: string): Choice {
  const row = store.row(threadId, cardId);
  if (!row || !isAskUserCard(row)) return;
  const card = row.card!;
  if (card.dismissed) return "dismissed";
  const bot = store.botByThread(threadId);
  const held = bot && queuedCardAnswer(bot.id, threadId, cardId);
  const answered = held?.answered ?? (store.loaded(threadId) || (card.answered && !answeredHere(store, threadId, cardId, card.answeredBy))
    ? settledAsk(store.messagesFor(threadId), cardId, bot ? store.activePath(threadId) : undefined)?.message.card?.answered
    : card.answered);
  if (!answered) return;
  return optionFor(card, answered);
}

function optionFor(card: NonNullable<Message["card"]>, answered: string): Choice {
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
      if (local?.seq !== seq) return;
      if (frame.pending) local.pending.add(source);
      else local.waiting.get(source)?.(frame.choice);
      return;
    }
    // A later tap must sort after every request this PC has granted, even when its device id sorts first.
    clock = Math.max(clock, seq);
    const response = { v: 1, kind: "card.reply", source: deviceId(), threadId, cardId, seq } as const;
    const reply = () => send(source, {
      ...response,
      choice: shared(threadId) ? local?.choice ?? choiceFor(store, threadId, cardId) : undefined,
    });
    if (local && local.choice === undefined && (local.sending || local.seq < seq || (local.seq === seq && deviceId() < source))) {
      local.deferred.set(source, reply);
      send(source, { ...response, pending: true });
    } else reply();
  }

  function disconnected(peer: string, feedClosed = true) {
    for (const claim of active.values()) {
      claim.waiting.get(peer)?.();
      if (feedClosed) claim.deferred.delete(peer);
    }
  }

  async function request(claim: Claim, peers: string[], threadId: string, cardId: string) {
    const deadline = setTimeout(() => {
      // A peer that acknowledged a competing send can still reject it.
      for (const [peer, finish] of claim.waiting) if (!claim.pending.has(peer)) finish();
    }, CLAIM_DEADLINE_MS);
    try {
      const replies = await Promise.all(peers.map(peer => new Promise<Choice>(resolve => {
        claim.waiting.set(peer, resolve);
        if (!send(peer, { v: 1, kind: "card.claim", source: deviceId(), threadId, cardId, seq: claim.seq })) resolve(undefined);
      })));
      return replies.find(reply => reply !== undefined);
    } finally {
      clearTimeout(deadline);
      claim.waiting.clear();
    }
  }

  async function run<T>(threadId: string, cardId: string, work: (settled?: Message) => Promise<T>, answered?: string): Promise<T> {
    const asked = store.row(threadId, cardId);
    if (!asked?.card?.askUser || !shared(threadId)) return work();
    const peers = connected();
    const key = `${threadId}:${cardId}`;
    const claim: Claim = { seq: ++clock, waiting: new Map(), pending: new Set(), deferred: new Map() };
    const release = () => {
      for (const reply of claim.deferred.values()) reply();
      claim.deferred.clear();
    };
    let unsubscribe: (() => void) | undefined;
    active.set(key, claim);
    try {
      const choice = peers.length ? await request(claim, peers, threadId, cardId) : undefined;
      if (choice === undefined) {
        claim.sending = true;
        // The linked row accepts the send before the engine finishes starting.
        unsubscribe = store.onChange(change => {
          if (change.type !== "message" || change.threadId !== threadId || change.message.answersCard !== cardId) return;
          if (change.imported && !store.groupByThread(threadId) && !store.onActivePath(threadId, [change.message.id]).size) return;
          const accepted = change.imported ? shownAnswer(change.message) : answered ?? shownAnswer(change.message);
          claim.choice = optionFor(asked.card!, accepted);
          release();
        });
        return await work();
      }
      claim.choice = choice;
      release();
      const card = { ...asked.card };
      if (choice === "dismissed") card.dismissed = true;
      else card.answered = choice === "answered" ? ANSWERED_IN_CHAT : choiceLabel(card.options[choice] ?? ANSWERED_IN_CHAT);
      return await work({ ...asked, card });
    } finally {
      unsubscribe?.();
      active.delete(key);
      release();
    }
  }

  return { receive, disconnected, run };
}

export function createCardAnswers(claims?: CardClaims) {
  const local = new KeyedTurns();
  return {
    run: local.run.bind(local),
    answering: (threadId: string, cardId: string) => local.has(`${threadId}:${cardId}`),
    answer<T>(threadId: string, cardId: string | undefined, answered: string | undefined, work: (settled?: Message) => Promise<T>) {
      if (!cardId) return work();
      return local.run(`${threadId}:${cardId}`, () => claims ? claims.run(threadId, cardId, work, answered) : work());
    },
  };
}
