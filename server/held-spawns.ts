// quiet-end cuts a turn at no_reply_needed before the model reads a sibling terminal_spawn's hold,
// so a hold still open when its turn settles comes back to the bot as one note and a wake.
import { endsNoteWindow } from "./pane-wake.ts";
import type { Message } from "./store.ts";

/** turnThread: the turn that settles it; the note goes to the bot's own chat. */
interface Hold { botId: string; turnThread: string; card: string; text: string }

export const heldSpawnNote = (text: string) => `[Wink note, automated, not from the person. Your terminal_spawn was not sent: ${text}]`;

export function createHeldSpawns(deps: {
  live(botId: string, threadId: string): boolean;
  messages(threadId: string): readonly Message[];
  note(botId: string, text: string): { threadId: string; id: string } | undefined;
}) {
  const open = new Map<string, Hold>();
  const sent = new Map<string, { threadId: string; id: string }>();
  const wroteSince = ({ threadId, id }: { threadId: string; id: string }) => {
    const messages = deps.messages(threadId);
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]!.id === id) return false;
      if (endsNoteWindow(messages[index]!)) return true;
    }
    return true;
  };
  const flush = (hold: Hold) => {
    const key = `${hold.botId}\0${hold.card}\0${hold.text}`;
    const prior = sent.get(key);
    if (prior && !wroteSince(prior)) return;
    const note = deps.note(hold.botId, heldSpawnNote(hold.text));
    if (note) sent.set(key, note);
  };
  return {
    held(botId: string, turnThread: string, card: string, text: string): void {
      const hold = { botId, turnThread, card, text };
      if (deps.live(botId, turnThread)) open.set(`${botId}\0${card}`, hold);
      else flush(hold);
    },
    launched(botId: string, card: string): void {
      open.delete(`${botId}\0${card}`);
      for (const key of sent.keys()) if (key.startsWith(`${botId}\0${card}\0`)) sent.delete(key);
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
