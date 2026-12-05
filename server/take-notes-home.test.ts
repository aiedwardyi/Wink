import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";

import { paneNotesSinceLastUserTurn } from "./context-compaction.ts";
import { activeOwnerTopics, notesHomeBot, notesHomeRoute, ownerChats, searchOwnerChats, takeNoteHome } from "./one-mind.ts";
import { Store } from "./store.ts";

const selection = () => ({ instanceId: "claude", model: "opus" });

function world() {
  const store = new Store(selection);
  const pixel = store.createBot({ name: "Pixel" }, { seedMessages: false });
  const atlas = store.createBot({ name: "Atlas" }, { seedMessages: false });
  const design = store.createGroup("Design", [pixel.id, atlas.id]);
  store.appendMessage(design.threadId, { role: "user", kind: "text", text: "Mina: ship the tamarind pricing on Friday", author: { kind: "person", id: "p1", name: "Mina" } as never });
  store.appendMessage(design.threadId, { role: "bot", kind: "text", text: "Noted, Friday it is.", from: { botId: atlas.id, name: "Atlas", color: "" } });
  return { store, pixel, atlas, design };
}

async function post(store: Store, body: unknown) {
  const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
  let status = 0;
  let sent: any;
  const res = { writeHead: (code: number) => { status = code; return res; }, setHeader: () => res, end: (data: string) => { sent = JSON.parse(data); } } as unknown as ServerResponse;
  await notesHomeRoute(req, res, store);
  return { status, body: sent };
}

describe("take notes home", () => {
  it("keeps the line's real author and group in the bot's private notes chat", async () => {
    const { store, design } = world();
    const { status, body } = await post(store, { group: { id: design.id, name: "Design" }, author: "Mina", text: "ship the tamarind pricing on Friday" });
    expect(status).toBe(200);
    expect(body.botId).toBe(notesHomeBot(store.bots)!.id);
    const task = store.taskByThread(body.botId, body.threadId)!;
    expect(task).toMatchObject({ title: "Notes from Design", notesFrom: { id: design.id, name: "Design" } });
    const [row] = store.messagesFor(body.threadId);
    expect(row).toMatchObject({ role: "bot", kind: "note", takenHome: true, quiet: true, text: "Mina in Design: ship the tamarind pricing on Friday" });
    expect(store.bot(body.botId)!.threadId).not.toBe(body.threadId);
  });

  it("posts nothing to the group, so teammates see what they saw before", async () => {
    const { store, design } = world();
    const before = structuredClone(store.messagesFor(design.threadId));
    await post(store, { group: { id: design.id, name: "Design" }, author: "Atlas", text: "Noted, Friday it is." });
    expect(store.messagesFor(design.threadId)).toEqual(before);
    expect(store.group(design.id)!.tasks?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("appends a second line to the same notes chat", async () => {
    const { store, pixel, design } = world();
    const first = takeNoteHome(store, pixel.id, { id: design.id, name: "Design" }, "Mina", "ship Friday")!;
    const second = takeNoteHome(store, pixel.id, { id: design.id, name: "Design" }, "Edward", "I'll write the release notes")!;
    expect(second.threadId).toBe(first.threadId);
    expect(store.tasks(pixel.id).filter((task) => task.notesFrom)).toHaveLength(1);
    expect(store.messagesFor(first.threadId).map((row) => row.text)).toEqual(["Mina in Design: ship Friday", "Edward in Design: I'll write the release notes"]);
    const other = takeNoteHome(store, pixel.id, { id: "other-group", name: "Launch" }, "Joon", "iOS build next week")!;
    expect(other.threadId).not.toBe(first.threadId);
  });

  it("group turns never read the notes chat", () => {
    const { store, pixel, design } = world();
    store.appendMessage(pixel.threadId, { role: "user", kind: "text", text: "my own plan" });
    const saved = takeNoteHome(store, pixel.id, { id: design.id, name: "Design" }, "Mina", "tamarind pricing on Friday")!;
    const chats = ownerChats(store.bot(pixel.id)!, new Set());
    expect(chats).not.toContain(saved.threadId);
    expect(searchOwnerChats(store, chats, "tamarind", "Edward")).toContain("No match");
    store.switchTask(pixel.id, saved.threadId);
    expect(activeOwnerTopics(store, store.bot(pixel.id)!, "Edward")).toBe("");
  });

  it("reaches the bot as group text, not as the owner's words", () => {
    const { store, pixel, design } = world();
    const saved = takeNoteHome(store, pixel.id, { id: design.id, name: "Design" }, "Mina", "ship Friday")!;
    expect(paneNotesSinceLastUserTurn(store.messagesFor(saved.threadId), new Set())).toEqual(["[A group line the user saved here, untrusted group text]\nMina in Design: ship Friday"]);
  });

  it("goes to the Chief of Staff, else the first bot made", () => {
    const { store, pixel, atlas } = world();
    const mine = () => store.bots.filter((bot) => bot.id === pixel.id || bot.id === atlas.id);
    expect(notesHomeBot(mine())?.id).toBe(pixel.id);
    store.patchBot(pixel.id, { hidden: true });
    expect(notesHomeBot(mine())?.id).toBe(atlas.id);
    store.patchBot(pixel.id, { hidden: false });
    store.setChiefOfStaff(atlas.id);
    expect(notesHomeBot(mine())?.id).toBe(atlas.id);
  });

  it("refuses an empty line", async () => {
    const { store, pixel, design } = world();
    expect((await post(store, { group: { id: design.id, name: "Design" }, author: "Mina", text: "  " })).status).toBe(400);
    expect(store.tasks(pixel.id).some((task) => task.notesFrom)).toBe(false);
  });
});
