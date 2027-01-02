import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as mdb from "./message-db.ts";
import { roomEchoesSinceLastUserTurn } from "./one-mind.ts";
import { createOwnerPosts, inAGroup, ONE_BOT_RULE, postToOwnerRoute, turnGroup, type OwnerPost } from "./owner-post.ts";
import { closeJoinedDb, endJoined, saveJoined, saveMyRoomBot, setJoinedState, setMyRoomBotTurn } from "./rooms/joined.ts";
import { Store } from "./store.ts";
import { WebhookSessions, webhookSession } from "./webhook-sessions.ts";

let store: Store;
let bot: ReturnType<Store["createBot"]>;
const crew = { id: "g1", name: "Crew" };
beforeEach(() => {
  store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  bot = store.createBot({ name: "Pixel" }, { seedMessages: false });
});
afterEach(() => {
  vi.restoreAllMocks();
  closeJoinedDb();
});
const sideThreads = () => new Set<string>();
const held = () => mdb.messageDatabase().prepare("SELECT post FROM owner_posts ORDER BY id").all().length;
const texts = () => store.messagesFor(bot.threadId).filter((row) => row.kind === "text").map((row) => row.text);

describe("a message left in the 1:1", () => {
  it("leaves the database alone at startup when no messages have ever waited", () => {
    const db = mdb.messageDatabase();
    const before = db.prepare("PRAGMA schema_version").get();
    createOwnerPosts({ store, sideThreads, writing: () => false }).deliver();
    expect(db.prepare("PRAGMA schema_version").get()).toEqual(before);
  });

  it("is one ordinary bot row that turns the chat unread, and the next turn is told", () => {
    const { post } = createOwnerPosts({ store, sideThreads, writing: () => false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(post({ botId: bot.id, group: crew, text: "The page is live." })).toBe(true);
    expect(texts()).toEqual(["hi", "Crew: The page is live."]);
    expect(store.messagesFor(bot.threadId).at(-1)).toMatchObject({ role: "bot", kind: "text" });
    expect(store.bot(bot.id)!.unread).toBe(true);
    const notes = roomEchoesSinceLastUserTurn(store.activePath(bot.threadId), new Set(), "Ada").join("\n");
    expect(notes).toContain('From "Crew" you left this message here in the 1:1: "The page is live."');
  });

  it("notifies once, when it shows, not while it waits", () => {
    const told: string[][] = [];
    let writing = true;
    const posts = createOwnerPosts({ store, sideThreads, writing: () => writing, notify: (who, threadId, text) => { told.push([who.id, threadId, text]); } });
    posts.post({ botId: bot.id, group: crew, text: "The page is live." });
    expect(told).toEqual([]);
    writing = false;
    posts.deliver();
    posts.deliver();
    expect(told).toEqual([[bot.id, bot.threadId, "Crew: The page is live."]]);
  });

  it("waits while the bot writes there, also through a restart, and shows once, in order", () => {
    let writing = true;
    const deps = { store, sideThreads, writing: () => writing };
    const first = createOwnerPosts(deps);
    expect(first.post({ botId: bot.id, group: crew, text: "One." })).toBe(false);
    expect(first.post({ botId: bot.id, group: crew, text: "Two." })).toBe(false);
    first.deliver();
    expect(texts()).toEqual([]);
    writing = false;
    createOwnerPosts(deps).deliver();
    expect(texts()).toEqual(["Crew: One.", "Crew: Two."]);
    createOwnerPosts(deps).deliver();
    expect(texts()).toHaveLength(2);
  });

  it("is dropped when its bot is gone, and the rest still show", () => {
    let writing = true;
    const posts = createOwnerPosts({ store, sideThreads, writing: () => writing });
    const gone = store.createBot({ name: "Gone" }, { seedMessages: false });
    posts.post({ botId: gone.id, group: crew, text: "Lost." });
    posts.post({ botId: bot.id, group: crew, text: "Kept." });
    store.deleteBot(gone.id);
    writing = false;
    posts.deliver();
    expect(texts()).toEqual(["Crew: Kept."]);
    expect(held()).toBe(0);
  });

  it("shows two messages with the same words, both", () => {
    const { post } = createOwnerPosts({ store, sideThreads, writing: () => false });
    post({ botId: bot.id, group: crew, text: "Done." });
    post({ botId: bot.id, group: crew, text: "Done." });
    expect(texts()).toEqual(["Crew: Done.", "Crew: Done."]);
  });

  it("is saved, shown and struck off together: a stop in between leaves it held and nothing shown", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const posts = createOwnerPosts({ store, sideThreads, writing: () => false });
    const append = mdb.appendMessage;
    let rows = 0;
    const stop = vi.spyOn(mdb, "appendMessage").mockImplementation((...args) => {
      if (++rows === 2) throw new Error("stopped");
      append(...args);
    });
    expect(posts.post({ botId: bot.id, group: crew, text: "Once." })).toBe(false);
    stop.mockRestore();
    expect(rows).toBe(2);
    expect(store.messagesFor(bot.threadId)).toEqual([]);
    const restarted = new Store(() => ({ instanceId: "claude", model: "opus" }));
    expect(restarted.messagesFor(bot.threadId)).toEqual([]);
    createOwnerPosts({ store: restarted, sideThreads, writing: () => false }).deliver();
    createOwnerPosts({ store: restarted, sideThreads, writing: () => false }).deliver();
    expect(restarted.messagesFor(bot.threadId).map((row) => row.kind)).toEqual(["note", "text"]);
    expect(held()).toBe(0);
  });

  it("is shown, not failed, when the unread mark cannot be saved", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(store, "patchBot").mockImplementation(() => { throw new Error("disk full"); });
    expect(createOwnerPosts({ store, sideThreads, writing: () => false }).post({ botId: bot.id, group: crew, text: "Here." })).toBe(true);
    expect(texts()).toEqual(["Crew: Here."]);
  });

  it("is never lost to a bad record beside it or a store that could not be read", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let writing = true;
    const posts = createOwnerPosts({ store, sideThreads, writing: () => writing });
    mdb.messageDatabase().prepare("INSERT INTO owner_posts (bot, post) VALUES (?, ?)").run(bot.id, "{half");
    posts.post({ botId: bot.id, group: crew, text: "Kept." });
    writing = false;
    const unreadable = vi.spyOn(mdb, "messageDatabase").mockImplementation(() => { throw new Error("busy"); });
    expect(() => posts.deliver()).not.toThrow();
    unreadable.mockRestore();
    expect(texts()).toEqual([]);
    posts.deliver();
    expect(texts()).toEqual(["Crew: Kept."]);
  });

  it("goes to the regular 1:1 while Notes or a side task is open, and waits only for a reply there", () => {
    const home = bot.threadId;
    store.appendMessage(home, { role: "user", kind: "text", text: "hi" });
    const side = store.createTask(bot.id, "Side")!;
    const asked: string[] = [];
    const posts = createOwnerPosts({ store, sideThreads: () => new Set([side.threadId]), writing: (_bot, threadId) => { asked.push(threadId); return threadId === side.threadId; } });
    expect(store.bot(bot.id)!.threadId).toBe(side.threadId);
    expect(posts.post({ botId: bot.id, group: crew, text: "For you." })).toBe(true);
    expect(asked).toEqual([home]);
    expect(store.messagesFor(side.threadId)).toEqual([]);
    expect(store.messagesFor(home).slice(1).map((row) => row.kind)).toEqual(["note", "text"]);
  });
});

describe("the rule every bot reads", () => {
  it("promises both tools only when the turn has them", () => {
    expect(ONE_BOT_RULE).toContain("In a group, use these when you have them: search_my_chats finds earlier 1:1 talk the task needs, post_to_owner leaves your owner a message");
  });

  it("says the 1:1 reaches the groups both ways: search and post", () => {
    expect(ONE_BOT_RULE.endsWith("In the 1:1, search_my_chats also finds what was said in your groups, and post_to_group writes in a group when your owner asks or the task needs it.")).toBe(true);
  });
});

describe("whether a bot is in a group", () => {
  it("counts a group here and a joined one, until the bot leaves the last, and no bot-to-bot channel", () => {
    const other = store.createBot({ name: "Other" }, { seedMessages: false });
    expect(inAGroup(store, bot.id)).toBe(false);
    store.createGroup("Channel", [bot.id, other.id], true);
    expect(inAGroup(store, bot.id)).toBe(false);
    const group = store.createGroup("Local", [bot.id]);
    expect([inAGroup(store, bot.id), inAGroup(store, other.id)]).toEqual([true, false]);

    const me = { id: "p1", name: "Ben" };
    const seat = { id: "tb-AAAAAAAAAAAAAAAA", name: "Pixel", color: "", owner: me.id };
    saveJoined("room1", "abcdefghijklmnop.wink.test", me, `wkg_${"k".repeat(43)}`);
    setJoinedState("room1", { version: 1, roomName: "Team", instructions: "", host: "Ada", me, people: [me], bots: [], teamBots: [seat] });
    saveMyRoomBot("room1", seat.id, bot.id);
    store.deleteGroup(group.id);
    expect([inAGroup(store, bot.id), inAGroup(store, other.id)]).toEqual([true, false]);
    endJoined("room1", "left");
    expect(inAGroup(store, bot.id)).toBe(false);
  });
});

describe("the group a turn runs in", () => {
  it("is a local group with the bot in it, or its seat in a group on another PC", () => {
    const group = store.createGroup("Local", [bot.id]);
    const other = store.createBot({ name: "Other" }, { seedMessages: false });
    expect(turnGroup(store, bot.id, group.threadId)).toEqual({ id: group.id, name: "Local" });
    expect(turnGroup(store, other.id, group.threadId)).toBeUndefined();
    expect(turnGroup(store, bot.id, bot.threadId)).toBeUndefined();

    const me = { id: "p1", name: "Ben" };
    const seat = { id: "tb-AAAAAAAAAAAAAAAA", name: "Pixel", color: "", owner: me.id };
    saveJoined("room1", "abcdefghijklmnop.wink.test", me, `wkg_${"k".repeat(43)}`);
    setJoinedState("room1", { version: 1, roomName: "Team", instructions: "", host: "Ada", me, people: [me], bots: [], teamBots: [seat] });
    saveMyRoomBot("room1", seat.id, bot.id);
    setMyRoomBotTurn("room1", seat.id, "task-1", 1);
    expect(turnGroup(store, bot.id, "task-1")).toEqual({ id: "room1", name: "Team" });
    expect(turnGroup(store, other.id, "task-1")).toBeUndefined();
    endJoined("room1", "left");
    expect(turnGroup(store, bot.id, "task-1")).toBeUndefined();
  });
});

describe("the post_to_owner route", () => {
  type Body = { text?: string | number; files?: string[] };
  async function send(patch: Partial<Parameters<typeof postToOwnerRoute>[2]> = {}, body: Body = { text: " The page is live. " }) {
    const post = vi.fn((_post: OwnerPost) => true);
    const server = createServer((req, res) => void postToOwnerRoute(req, res, { caller: () => ({ botId: bot.id, threadId: "t" }), group: () => crew, readOnly: () => false, post, ...patch }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      // SAFETY: a server listening on a TCP port has an address with that port.
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}`, { method: "POST", body: JSON.stringify(body) });
      return { status: res.status, said: await res.text(), posted: post.mock.calls.map(([sent]) => sent) };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it("leaves the text for the bot whose turn it is", async () => {
    expect(await send()).toEqual({ status: 200, said: JSON.stringify({ text: "Left in your 1:1." }), posted: [{ botId: bot.id, group: crew, text: "The page is live." }] });
    expect((await send({ post: () => false })).said).toContain("as soon as your reply there ends");
  });

  it("refuses a run started from outside, by its own session's token", async () => {
    const { callers } = new WebhookSessions();
    const session = webhookSession(bot.id, "t", "t", { role: "webhookTask" });
    // SAFETY: naming a caller never reads the session's engine, which is all this leaves out.
    callers.helpers.set(`Bearer ${session.token}`, { ...session, requests: new Set(), background: false } as never);
    const refused = await send({ caller: () => callers.resolve(`Bearer ${session.token}`) });
    expect(refused).toMatchObject({ status: 403, posted: [] });
    expect(refused.said).toContain("started from outside");
  });

  it("refuses an unknown sender, a read-only turn, the 1:1 itself and a body that is not one text", async () => {
    expect(await send({ caller: () => undefined })).toMatchObject({ status: 403, posted: [] });
    expect(await send({ readOnly: () => true })).toMatchObject({ status: 403, posted: [] });
    const own = await send({ group: () => undefined });
    expect(own).toMatchObject({ status: 403, posted: [] });
    expect(own.said).toContain("just say it here");
    for (const body of [{}, { text: "  " }, { text: 4 }, { text: "a".repeat(20_001) }, { text: "hi", files: ["a.png"] }]) {
      expect(await send({}, body)).toMatchObject({ status: 400, posted: [] });
    }
  });
});
