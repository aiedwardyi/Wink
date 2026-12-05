import { useEffect, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { api } from "@/state/store";

// on this PC: whether an import ever saved something, the chats it was hidden in; Wink keeps each bot's X for every PC
const KEY = "wink.importOffer";
const KEEP = 200;
const savedSchema = z.object({ done: z.boolean().optional(), hidden: z.array(z.string()).optional() });
type Saved = z.infer<typeof savedSchema>;

function read(): Saved {
  try {
    const saved = savedSchema.safeParse(JSON.parse(localStorage.getItem(KEY) ?? "{}"));
    return saved.success ? saved.data : {};
  } catch {
    return {};
  }
}

let version = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const bump = () => {
  version++;
  for (const listener of listeners) listener();
};

function save(change: (saved: Saved) => Saved) {
  try {
    localStorage.setItem(KEY, JSON.stringify(change(read())));
  } catch {
    /* a private window can refuse storage; the offer then lives for this visit */
  }
  bump();
}

const has = (list: string[] | undefined, threadId: string) => list?.includes(threadId) === true;
const withThread = (list: string[] = [], threadId: string, on: boolean) => {
  const rest = list.filter((id) => id !== threadId);
  return on ? [...rest, threadId].slice(-KEEP) : rest;
};

// this visit only: chats the card was brought back to, and chats whose saved result was closed
const opened = new Set<string>();
const closed = new Set<string>();
// the last answers, so a chat opened after them paints without waiting
let offered: boolean | null = null;
const ownImport = new Set<string>();
// each bot's last X or Import memory sent to Wink, so the check after it reads it
const told = new Map<string, Promise<unknown>>();
const tell = (botId: string, on: boolean) =>
  told.set(botId, api(`/api/about-you/decline/${encodeURIComponent(botId)}`, { method: on ? "POST" : "DELETE" }).catch(() => {}));

export const importOffer = {
  /** The X: gone from this bot's chat, on every PC. */
  hide(threadId: string, botId: string) {
    opened.delete(threadId);
    tell(botId, true);
    save((saved) => ({ ...saved, hidden: withThread(saved.hidden, threadId, true) }));
  },
  /** The slim row or the bot's Import memory item: the full card, open, in this chat. */
  open(threadId: string, botId: string) {
    opened.add(threadId);
    closed.delete(threadId);
    tell(botId, false);
    save((saved) => ({ ...saved, hidden: withThread(saved.hidden, threadId, false) }));
  },
  /** A send puts a card brought back below the messages back in its slim row. */
  sent(threadId: string) {
    if (opened.delete(threadId)) bump();
  },
  /** Closing a saved result. */
  close(threadId: string) {
    opened.delete(threadId);
    closed.add(threadId);
    bump();
  },
  /** An import saved something: no chat offers it again, and this one keeps its result on screen. */
  imported(threadId: string, botId: string) {
    opened.add(threadId);
    ownImport.add(botId);
    importOffer.saved();
  },
  /** Import Memory in Settings saved something: no chat offers it again. */
  saved() {
    save((saved) => ({ ...saved, done: true }));
  },
};

export type ImportOfferView = {
  /** The bot's card; null until known. */
  card: boolean | null;
  /** The one-line row above the message box. */
  slim: boolean;
  /** Brought back by the user, so it opens with its steps showing. */
  opened: boolean;
};

/** A 1:1 chat offers the import before its first message and keeps a slim row after it, while Wink still offers it for the bot, until an import saves something on this PC or the X hides it. */
export function useImportOffer(botId: string, threadId: string, empty: boolean): ImportOfferView {
  useSyncExternalStore(subscribe, () => version, () => version);
  const saved = read();
  const ask = saved.done !== true && !has(saved.hidden, threadId) && !closed.has(threadId);
  const after = told.get(botId);
  const [offer, setOffer] = useState(offered && !ownImport.has(botId));
  useEffect(() => {
    if (!ask) return;
    let gone = false;
    const check = () => api(`/api/about-you?bot=${encodeURIComponent(botId)}`);
    void (after ? after.then(check) : check()).then((body) => {
      offered = Array.isArray(body?.sources) && !body.sources.length && body.declined !== true;
      if (body?.imported === true) ownImport.add(botId);
      if (!gone) setOffer(offered && !ownImport.has(botId) && body.dismissed !== true);
    }).catch(() => {
      if (!gone) setOffer(false);
    });
    return () => {
      gone = true;
    };
  }, [botId, ask, after]);
  const auto = ask ? offer : false;
  // brought back or holding a saved result for this visit to the chat only
  useEffect(() => () => {
    opened.delete(threadId);
  }, [threadId]);
  const reopened = opened.has(threadId);
  return {
    card: reopened || (empty ? auto : false),
    slim: !empty && !reopened && auto === true,
    opened: reopened,
  };
}
