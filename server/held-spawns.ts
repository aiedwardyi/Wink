// quiet-end cuts a turn at no_reply_needed before the model reads a sibling terminal_spawn's hold,
// so a hold still open when its turn settles comes back to the bot as one note and a wake.
import { PLAYBOOK_HOLD } from "./harness-playbook.ts";
import { endsNoteWindow } from "./pane-wake.ts";
import type { Message } from "./store.ts";

/** turnThread: the turn that settles it; the note goes to the bot's own chat. */
interface Hold { botId: string; turnThread: string; card: string; text: string }
type Sent = { threadId: string; id: string };

// The playbook hold asks for a different command, so any pass or a playbook read settles it.
const PLAYBOOK = "\0playbook";
const SENT_PER_BOT = 50;
const holdKey = (card: string, text: string) => text === PLAYBOOK_HOLD ? PLAYBOOK : card.replace(/\\/g, "/");

export const heldSpawnNote = (text: string) => `[Wink note, automated, not from the person. Your terminal_spawn was not sent: ${text}]`;

/** noteType is set only here, so no pane or mailbox can write a row that is delivered unwrapped. */
export const heldSpawnRow = (text: string): Omit<Message, "id" | "at"> => ({ role: "bot", kind: "note", noteType: "held-spawn", text: heldSpawnNote(text) });

export function createHeldSpawns(deps: {
  live(botId: string, threadId: string): boolean;
  messages(threadId: string): readonly Message[];
  note(botId: string, row: Omit<Message, "id" | "at">): Sent | undefined;
}) {
  const open = new Map<string, Hold>();
  const sent = new Map<string, Map<string, Sent>>();
  const wroteSince = ({ threadId, id }: Sent) => {
    const messages = deps.messages(threadId);
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]!.id === id) return false;
      if (endsNoteWindow(messages[index]!)) return true;
    }
    return true;
  };
  const flush = (hold: Hold) => {
    const key = `${hold.card}\0${hold.text}`;
    const bot = sent.get(hold.botId) ?? new Map<string, Sent>();
    const prior = bot.get(key);
    if (prior && !wroteSince(prior)) return;
    const note = deps.note(hold.botId, heldSpawnRow(hold.text));
    if (!note) return;
    bot.delete(key);
    bot.set(key, note);
    if (bot.size > SENT_PER_BOT) bot.delete(bot.keys().next().value!);
    sent.set(hold.botId, bot);
  };
  const clear = (botId: string, card: string) => {
    open.delete(`${botId}\0${card}`);
    const bot = sent.get(botId);
    if (bot) for (const key of bot.keys()) if (key.startsWith(`${card}\0`)) bot.delete(key);
  };
  return {
    held(botId: string, turnThread: string, card: string, text: string): void {
      const hold = { botId, turnThread, card: holdKey(card, text), text };
      if (deps.live(botId, turnThread)) open.set(`${botId}\0${hold.card}`, hold);
      else flush(hold);
    },
    launched(botId: string, card: string): void {
      clear(botId, holdKey(card, ""));
      clear(botId, PLAYBOOK);
    },
    playbookRead(botId: string): void {
      clear(botId, PLAYBOOK);
    },
    forget(botId: string): void {
      sent.delete(botId);
      for (const [key, hold] of open) if (hold.botId === botId) open.delete(key);
    },
    settled(threadId: string): void {
      if (!open.size) return;
      for (const [key, hold] of open) {
        if (hold.turnThread !== threadId) continue;
        open.delete(key);
        flush(hold);
      }
    },
  };
}
