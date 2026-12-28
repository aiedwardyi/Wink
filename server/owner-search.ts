// Who may have a bot search its 1:1 from a group, and the joined-room sessions such a search leaves words in.
import type { ResumeSeed } from "./turn-context.ts";

/** What one person in a group may ask of one bot: all its owner may, once it is shared; work, by the older per-person switch; or only an answer. `shared` is false once its owner turned sharing off. */
export function botAccess(starter: string, bot: { id: string; owner: string; shared?: boolean }, works: boolean): "all" | "work" | "answer" {
  if (starter === bot.owner || bot.shared) return "all";
  return bot.shared ?? works ? "work" : "answer";
}

/** Whether a turn this person's line started may search the bot's 1:1 with its owner. `allowed` is the person the owner opened this one turn for. */
export function maySearchOwnerChats(starter: string, bot: { id: string; owner: string; shared?: boolean; allowed?: string }): boolean {
  return starter === bot.allowed || botAccess(starter, bot, false) === "all";
}

/** A teammate's question that waits for the bot's owner: its answer is in their 1:1. `id` names the person's first line. */
export interface OwnerAsk {
  id: string;
  botId: string;
  person: { id: string; name: string };
  text: string;
  /** Only a lesson: the words of the line a yes takes out of the bot's notes. */
  over?: string;
}
/** What the owner says to a teammate's lesson: in all their chats, or only in the group. */
export type LessonAnswer = "everywhere" | "here";
export type OwnerAnswer = "allow" | "share" | "deny" | LessonAnswer;
export const isLessonAnswer = (answer: OwnerAnswer): answer is LessonAnswer => answer === "everywhere" || answer === "here";
export const isOwnerAnswer = (answer: unknown): answer is OwnerAnswer => answer === "allow" || answer === "share" || answer === "deny" || answer === "everywhere" || answer === "here";
export const OWNER_ANSWERS = "answer must be allow, share, deny, everywhere or here";

/** All a bot hears of a find its owner has not opened to the person who asked. */
export const askedOwnerLine = (owner: string) =>
  `Nothing is shown: ${owner} has to say yes first, and has just been asked. Say in one line that you asked ${owner}, then end your turn.`;

/** The answer to a search on a turn someone else's bot passed on: the owner began it, but these are not their words. */
export const chainShutLine = (owner: string) =>
  `Nothing was searched: another member's bot passed this on to you, so your 1:1 with ${owner} stays closed here. Do the rest of the task. If you needed it, say in one line that you can't look there for another member's bot.`;

/** The same on a turn guests read: a guest's words may ask for what is in there. */
export const guestShutLine = (owner: string) =>
  `Nothing was searched: people outside the team read this answer, so your 1:1 with ${owner} stays closed here. Do the rest of the task. If you needed it, say in one line that you can't look there for an answer guests read.`;

/** Ends the prompt of the turn the owner's yes started: the group still shows that the bot had to ask. */
export const ownerSaidYesLine = (owner: string, ownTools = false) => ownTools ? `(${owner} said yes.)` : `(${owner} said yes: look in your 1:1 with search_my_chats now, and answer.)`;

/** A joined room's turns resume one engine session, so a search's results stay in it: someone else's turn starts over instead. */
export class SearchedSessions {
  // null: whatever session the thread has may hold results; a string: that one does; undefined: none does
  private readonly held = new Map<string, string | null | undefined>();

  searched(threadId: string): void {
    this.held.set(threadId, null);
  }

  /** Call as each turn starts; true when it must not resume `cursor`. */
  startsOver(threadId: string, guest: boolean, cursor: ResumeSeed["cursor"]): boolean {
    // a session from before this run may hold a search nobody here saw
    if (!this.held.has(threadId)) this.held.set(threadId, cursor === undefined ? undefined : null);
    const held = this.held.get(threadId);
    if (!guest || held === undefined) return false;
    const key = JSON.stringify(cursor ?? null);
    const over = held === null || held === key;
    this.held.set(threadId, over ? key : undefined);
    return over;
  }
}
