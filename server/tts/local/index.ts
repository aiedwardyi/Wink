import type { joinedEntry, joinedRoom } from "../../rooms/joined.ts";
import type { Message, Store } from "../../store.ts";
import { reader } from "./reader.ts";
import { readable, readingRoute } from "./route.ts";

interface Conversations {
  known: (thread: string) => boolean;
  message: (thread: string, id: string) => Message | undefined;
  visible: (row: Message) => Message;
  room: (thread: string) => boolean;
  entry: (thread: string, id: string) => { author: { kind: string }; text: string } | null;
}

export function savedText(source: Conversations) {
  return (thread: string, id: string, joined: boolean) => {
    if (joined) {
      if (!source.room(thread)) return;
      const row = source.entry(thread, id);
      return row?.author.kind === "bot" ? row.text : undefined;
    }
    if (!source.known(thread)) return;
    const row = source.message(thread, id);
    return row && readable(source.visible(row));
  };
}

export function createReading(dir: string, store: Store, room: typeof joinedRoom, entry: typeof joinedEntry,
  visible: Conversations["visible"]) {
  return readingRoute(savedText({
    known: thread => Boolean(store.botByThread(thread) || store.groupByThread(thread)),
    message: (thread, id) => store.row(thread, id),
    visible,
    room: thread => Boolean(room(thread)),
    entry,
  }), reader(dir));
}
