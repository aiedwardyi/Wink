import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { messageDatabase } from "./message-db.ts";
import { createOwedEchoes } from "./owed-echoes.ts";
import { Store } from "./store.ts";

const selection = () => ({ instanceId: "claude", model: "opus" });
const owedBy = (store: Store) => createOwedEchoes({ store, sideThreads: () => new Set(), owner: () => "Ada" });
const held = () => messageDatabase().prepare("SELECT id FROM owed_echoes").all().length;

let store: Store;
let bot: ReturnType<Store["createBot"]>;
let room: ReturnType<Store["createGroup"]>;
let owed: ReturnType<typeof owedBy>;
beforeEach(() => {
  store = new Store(selection);
  bot = store.createBot({ name: "Pixel" }, { seedMessages: false });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
  room = store.createGroup("Crew", [bot.id]);
  owed = owedBy(store);
});
const ask = (text: string) => {
  const row = store.appendMessage(room.threadId, { role: "user", kind: "text", text });
  return owed.start({ bot: bot.id, room: room.id, thread: room.threadId, since: row.id, ask: row.id });
};
const answer = (text: string, extra: { roomEntryId?: string } = {}) => store.appendMessage(room.threadId, { role: "bot", kind: "text", text, from: { botId: bot.id, name: "Pixel", color: "" }, ...extra });
const notes = (from = store) => from.messagesFor(bot.threadId).filter((row) => row.roomEcho).map((row) => row.text);
const failing = (work: () => void) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  messageDatabase().exec("CREATE TRIGGER no_notes BEFORE INSERT ON messages WHEN json_extract(NEW.json, '$.roomEcho') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'no room'); END");
  try {
    work();
  } finally {
    messageDatabase().exec("DROP TRIGGER no_notes");
    warn.mockRestore();
  }
};

describe("the note a group turn owes its bot's 1:1", () => {
  it("is written once when the turn settles, and by a restart when Wink stopped before it", () => {
    const turn = ask("one?");
    answer("First.");
    owed.settle(turn);
    owed.drop(turn);
    expect(notes()).toEqual(['In "Crew", Ada said: "one?"\nYou answered: "First."']);
    ask("two?");
    answer("Second.");
    const restarted = new Store(selection);
    owedBy(restarted).retry();
    owedBy(restarted).retry();
    expect(notes(restarted).slice(1)).toEqual(['In "Crew", Ada said: "two?"\nYou answered: "Second."']);
    expect(held()).toBe(0);
  });

  it("stays owed through a start whose bot or group list does not load", () => {
    ask("one?");
    answer("First.");
    for (const name of ["bots.json", "groups.json"]) {
      const path = join(DATA_DIR, name);
      const list = readFileSync(path, "utf8");
      writeFileSync(path, "[{");
      owedBy(new Store(selection)).retry();
      expect(held(), name).toBe(1);
      writeFileSync(path, list);
    }
    const restarted = new Store(selection);
    owedBy(restarted).retry();
    expect(notes(restarted)).toHaveLength(1);
  });

  it("comes with the next answer after a failed write, each answer under its own ask", () => {
    failing(() => {
      const turn = ask("one?");
      answer("First.");
      owed.settle(turn);
    });
    expect(notes()).toEqual([]);
    const next = ask("two?");
    answer("Second.");
    owed.retry();
    expect(notes()).toEqual(['In "Crew", Ada said: "one?"\nYou answered: "First."']);
    owed.settle(next);
    expect(notes().slice(1)).toEqual(['In "Crew", Ada said: "two?"\nYou answered: "Second."']);
    expect(held()).toBe(0);
  });

  it("is dropped with a turn that did not settle, and with its bot or its group", () => {
    const stalled = ask("one?");
    answer("Half");
    owed.drop(stalled);
    expect([notes(), held()]).toEqual([[], 0]);
    ask("two?");
    store.deleteGroup(room.id);
    expect(held()).toBe(0);
    room = store.createGroup("Crew", [bot.id]);
    ask("three?");
    store.deleteBot(bot.id);
    expect(held()).toBe(0);
  });

  it("is left out when a hosted group never took the answer", () => {
    store.patchGroup(room.id, { hosted: { roomId: "r1" } });
    ask("one?");
    answer("Not sent.");
    owedBy(new Store(selection)).retry();
    ask("two?");
    answer("Sent.", { roomEntryId: "e1" });
    const restarted = new Store(selection);
    owedBy(restarted).retry();
    expect(notes(restarted)).toEqual(['In "Crew", Ada said: "two?"\nYou answered: "Sent."']);
  });
});
