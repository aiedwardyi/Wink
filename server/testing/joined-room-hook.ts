// Preloaded with --import into a harness boot: the door to rooms this PC joined stays on this PC. The test drops JSON
// commands into JOINED_ROOM_CTL/in (seed a joined room, hear a line in it); each is acked, and each answer a bot here
// would post to the host is logged instead, as lines of JOINED_ROOM_CTL/out.ndjson.
import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

import { GuestClient as DoorClient, type GuestClientDeps, type GuestResult } from "../rooms/guest-client.ts";
import { addJoinedEntries, joinedEntries, keepSentLine, personLineKey, saveJoined, saveMyRoomBot, setJoinedState, type JoinedEntry, type JoinedState } from "../rooms/joined.ts";

export { movedHosts, roomCodeHost, uploadDeadline } from "../rooms/guest-client.ts";

type Command =
  | { op: "seed"; roomId: string; state: JoinedState; bots: Array<{ id: string; botId: string }> }
  | { op: "line"; roomId: string; entry: Omit<JoinedEntry, "seq" | "at">; mine?: boolean };

const ctl = process.env.JOINED_ROOM_CTL!;
const log = (entry: Record<string, unknown>) => appendFileSync(join(ctl, "out.ndjson"), `${JSON.stringify(entry)}\n`);
const nextSeq = (roomId: string) => (joinedEntries(roomId, 1)[0]?.seq ?? 0) + 1;
const unavailable = { ok: false, status: 503, error: "unavailable" } as const;

export class GuestClient extends DoorClient {
  private readonly local: GuestClientDeps;
  private pump: NodeJS.Timeout | null = null;

  constructor(deps: GuestClientDeps) {
    super(deps);
    this.local = deps;
  }

  override start(): void {
    this.pump ??= setInterval(() => this.takeCommands(), 20);
  }

  override stop(): void {}

  private takeCommands() {
    for (const name of readdirSync(join(ctl, "in")).filter((each) => each.endsWith(".json")).sort()) {
      const path = join(ctl, "in", name);
      const command = JSON.parse(readFileSync(path, "utf8")) as Command;
      rmSync(path);
      try {
        this.apply(command);
        log({ ack: name });
      } catch (error) {
        log({ ack: name, error: String((error as Error)?.stack ?? error) });
      }
    }
  }

  private apply(command: Command): void {
    if (command.op === "seed") {
      saveJoined(command.roomId, "door.invalid", command.state.me, `wkg_${"k".repeat(43)}`);
      setJoinedState(command.roomId, command.state);
      for (const bot of command.bots) saveMyRoomBot(command.roomId, bot.id, bot.botId);
      return;
    }
    const entry = { ...command.entry, seq: nextSeq(command.roomId), at: Date.now() };
    // a line of this PC's person counts as theirs because this PC sent it
    if (command.mine) keepSentLine(command.roomId, entry.id, personLineKey(entry.text, entry.replyToId, entry.files?.map((file) => file.id)));
    addJoinedEntries(command.roomId, [entry], entry.seq);
    if (command.mine) this.local.onSent?.(command.roomId, entry);
    else this.local.onLine?.(command.roomId, entry);
  }

  override botSend(roomId: string, id: string, text: string, replyToId?: string): Promise<GuestResult<JoinedEntry>> {
    const seq = nextSeq(roomId);
    const entry: JoinedEntry = { seq, id: `answer-${seq}`, at: Date.now(), author: { kind: "bot", id, name: id }, text, ...(replyToId ? { replyToId } : {}) };
    addJoinedEntries(roomId, [entry], seq);
    log({ answer: { roomId, id, text, replyToId } });
    return Promise.resolve({ ok: true, value: entry });
  }

  override botPicture(): Promise<GuestResult<JoinedEntry>> {
    return Promise.resolve(unavailable);
  }

  override file(): ReturnType<DoorClient["file"]> {
    return Promise.resolve(unavailable);
  }

  override botsWorking(): void {}
}

// the hook's own imports above already hold the real door; every later import of it gets this one
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.endsWith("/server/rooms/guest-client.ts") && context.parentURL !== import.meta.url ? { ...resolved, url: import.meta.url } : resolved;
  },
});
