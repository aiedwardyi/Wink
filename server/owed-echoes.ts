// A room turn's note for its bot's 1:1, owed from the turn's start: a stop or a failed write before the note
// is there only delays it.
import { hasTable, makeTable } from "./lazy-table.ts";
import { messageDatabase } from "./message-db.ts";
import { ownerHome, writeRoomEcho } from "./one-mind.ts";
import type { Store } from "./store.ts";

/** `since` is the room's last row before the turn; `id` is missing while it could not be saved. */
export interface OwedEcho {
  id?: number;
  bot: string;
  room: string;
  thread: string;
  since?: string;
  ask?: string;
  /** its last row, for one saved answer; a turn's note takes all its bot says until it is over */
  until?: string;
}

export function createOwedEchoes(deps: { store: Pick<Store, "bot" | "group" | "messagesFor" | "activePath" | "appendTogether" | "onChange" | "botsFile" | "groupsFile">; sideThreads: () => ReadonlySet<string>; owner: () => string }) {
  const { store } = deps;
  const running = new Set<number>();
  store.onChange((change) => {
    const gone = change.type === "bot.deleted" ? change.botId : change.type === "group.deleted" ? change.groupId : undefined;
    if (gone && hasTable(messageDatabase(), "owed_echoes")) messageDatabase().prepare("DELETE FROM owed_echoes WHERE bot = ? OR room = ?").run(gone, gone);
  });
  const strike = (id: number) => {
    messageDatabase().prepare("DELETE FROM owed_echoes WHERE id = ?").run(id);
  };
  const save = (turn: OwedEcho) => {
    try {
      const database = makeTable(messageDatabase(), "owed_echoes", "id INTEGER PRIMARY KEY, bot TEXT NOT NULL, room TEXT NOT NULL, thread TEXT NOT NULL, since TEXT, ask TEXT, until TEXT");
      // one still owed from an earlier turn ends where this turn begins
      database.prepare("UPDATE owed_echoes SET until = ? WHERE bot = ? AND thread = ? AND until IS NULL AND id NOT IN (SELECT value FROM json_each(?))").run(turn.since ?? null, turn.bot, turn.thread, JSON.stringify([...running]));
      turn.id = Number(database.prepare("INSERT INTO owed_echoes (bot, room, thread, since, ask, until) VALUES (?, ?, ?, ?, ?, ?)").run(turn.bot, turn.room, turn.thread, turn.since ?? null, turn.ask ?? null, turn.until ?? null).lastInsertRowid);
    } catch (error) {
      console.warn("[rooms] a turn's note could not be kept", error);
    }
  };
  const tell = (owed: { id: number; bot: string; room: string; thread: string; since: string | null; ask: string | null; until: string | null }) => {
    const bot = store.bot(owed.bot);
    const group = store.group(owed.room);
    if ((!bot && store.botsFile === "unreadable") || (!group && store.groupsFile === "unreadable")) return;
    if (!bot || !group) return strike(owed.id);
    const rows = store.messagesFor(owed.thread);
    const after = (id: string | null) => rows.findIndex((row) => row.id === id) + 1;
    const since = after(owed.since);
    const until = after(owed.until) || undefined;
    // a hosted room took the answer only once it has its entry
    const taken = !group.hosted || rows.slice(since, until).some((row) => row.from?.botId === bot.id && row.roomEntryId);
    if ((owed.since && !since) || !taken) return strike(owed.id);
    const side = deps.sideThreads();
    if (!ownerHome(bot, side)) return;
    if (!writeRoomEcho(store, bot, group, owed.thread, since, deps.owner(), owed.ask ?? undefined, side, until, () => strike(owed.id))) strike(owed.id);
  };
  /** Writes every note still owed by a turn that is over; one that fails stays owed, and never stops the rest or the caller. */
  const retry = () => {
    try {
      if (!hasTable(messageDatabase(), "owed_echoes")) return;
      // SAFETY: This projection selects owed_echoes' own columns.
      for (const owed of messageDatabase().prepare("SELECT * FROM owed_echoes ORDER BY id").all() as Array<Parameters<typeof tell>[0]>) {
        if (running.has(owed.id)) continue;
        try {
          tell(owed);
        } catch (error) {
          console.warn("[rooms] the 1:1 was not told of an answer", error);
        }
      }
    } catch (error) {
      console.warn("[rooms] owed notes could not be read", error);
    }
  };
  return {
    retry,
    start(turn: OwedEcho): OwedEcho {
      save(turn);
      if (turn.id !== undefined) running.add(turn.id);
      return turn;
    },
    /** The room took the turn's answer. */
    settle(turn: OwedEcho): void {
      if (turn.id === undefined) save(turn);
      else running.delete(turn.id);
      retry();
    },
    /** The turn ended with nothing to tell; after settle this does nothing. */
    drop(turn: OwedEcho): void {
      if (turn.id === undefined || !running.delete(turn.id)) return;
      try {
        strike(turn.id);
      } catch (error) {
        console.warn("[rooms] an ended turn's note stays owed", error);
      }
    },
  };
}
