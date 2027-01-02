import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { markdownPictureTargets } from "../../shared/markdown-pictures.ts";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { closeAsksDb, configureRoomAsks, roomAsks, type HostedGroup } from "./asks.ts";
import { closeRoomsDb, createRoom, recentRoomEntries } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, removeRoomPerson, removeRoomTeamBot } from "./door.ts";
import type { DoorFrame } from "./door-streams.ts";
import { saveRoomStream } from "./files.ts";
import { closeInvitesDb, createInvite } from "./invites.ts";
import { createPeopleOnlyRoom, peopleOnlyRoom } from "./people-only.ts";
import { hostedSend } from "./send.ts";
import { removeTestData } from "../testing/test-home.ts";

vi.mock("../../shared/markdown-pictures.ts", { spy: true });
vi.mock("node:worker_threads", { spy: true });

const HOST = "abcdefghijklmnop.wink.test";
const PORTRAIT = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";

let server: Server;
let port = 0;
let store: Store;
let group: HostedGroup;
let wink: string;

type Reply = { status: number; body: any };

function call(path: string, method: string, key?: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: HOST, "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function frames(path: string, key: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: HOST, authorization: `Bearer ${key}` }, agent: false }, (res) => {
      const head = Number(res.headers["x-orbit-room-head"]);
      const out: DoorFrame[] = [];
      let text = "";
      res.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        let cut: number;
        while ((cut = text.indexOf("\n\n")) >= 0) {
          const block = text.slice(0, cut);
          text = text.slice(cut + 2);
          if (block.startsWith("data: ")) out.push(JSON.parse(block.slice(6)));
        }
        if (out.some((frame) => frame.kind === "entry" && frame.entry.seq === head)) {
          req.destroy();
          resolve(out);
        }
      });
      res.on("error", () => {});
    });
    req.on("error", (error) => (error.message.includes("socket hang up") ? undefined : reject(error)));
    req.end();
  });
}

async function join(name: string): Promise<{ key: string; id: string }> {
  const { invite, secret } = createInvite(group.hosted.roomId, name, ["Edward", "Wink"]);
  const res = await call("/room/v1/join", "POST", undefined, { code: `wkr1:${HOST}:${invite.id}.${secret}` });
  expect(res.status).toBe(200);
  return { key: res.body.key, id: res.body.person.id };
}

const room = (path: string) => `/room/v1/rooms/${group.hosted.roomId}/${path}`;

beforeAll(async () => {
  server = createServer((req, res) => void handleRoomDoor(req, res, { host: HOST, peer: null }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  closeInvitesDb();
  closeAsksDb();
  closeRoomsDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  wink = store.patchBot(store.createBot().id, { name: "Wink", color: "purple" })!.id;
  group = store.createGroup("Team", [wink], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });
  configureRoomDoor({ store, hostName: () => "Edward" });
});

afterEach(() => {
  server.closeAllConnections();
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeInvitesDb();
  closeAsksDb();
  closeRoomsDb();
});

describe("teammates' own bots", () => {
  it("adds a teammate's bot under a host-minted id with its owner, names unique in the room", async () => {
    const peter = await join("Peter");
    const added = await call(room("bots"), "POST", peter.key, { name: "Pete-Coder", color: "teal" });
    expect(added.status).toBe(200);
    expect(added.body.bot).toMatchObject({ owner: peter.id, name: "Pete-Coder", color: "teal" });
    expect(added.body.bot.id).toMatch(/^tb-[\w-]{16}$/);
    expect((await call(room("bots"), "POST", peter.key, { name: "wink", color: "teal" })).status).toBe(409);
    expect((await call(room("bots"), "POST", peter.key, { name: "Peter", color: "teal" })).status).toBe(409);
    const snapshot = await call(room("snapshot?with=bots"), "GET", peter.key);
    expect(snapshot.body.state.teamBots).toEqual([{ id: added.body.bot.id, name: "Pete-Coder", color: "teal", owner: peter.id }]);
    expect(snapshot.body.state.bots).toEqual([{ id: wink, name: "Wink", color: "purple", mascotStyle: store.bot(wink)!.mascotStyle }]);
    // A later joiner can't take the bot's name.
    const { invite, secret } = createInvite(group.hosted.roomId, "Pete-Coder", ["Edward", "Wink"]);
    expect((await call("/room/v1/join", "POST", undefined, { code: `wkr1:${HOST}:${invite.id}.${secret}` })).status).toBe(409);
  });

  it("carries each bot's own pick to every PC, and drops one it can't read", async () => {
    store.patchBot(wink, { mascotStyle: "icon-21" });
    const peter = await join("Peter");
    const added = await call(room("bots"), "POST", peter.key, { name: "포키", color: "", mascotStyle: "icon-11" });
    expect(added.body.bot).toMatchObject({ name: "포키", mascotStyle: "icon-11" });
    expect((await call(room("bots"), "POST", peter.key, { name: "Junk", color: "teal", mascotStyle: "<img>" })).body.bot).not.toHaveProperty("mascotStyle");
    const { state } = (await call(room("snapshot?with=bots"), "GET", peter.key)).body;
    expect(state.teamBots.map((bot: { mascotStyle?: string }) => bot.mascotStyle)).toEqual(["icon-11", undefined]);
    expect(state.bots).toEqual([{ id: wink, name: "Wink", color: "purple", mascotStyle: "icon-21" }]);
  });

  it("keeps a bot's picture off the limit names share", async () => {
    const peter = await join("Peter");
    const ids: string[] = [];
    for (let n = 1; n <= 5; n++) ids.push((await call(room("bots"), "POST", peter.key, { name: `Bot ${n}` })).body.bot.id);
    for (let n = 1; n <= 5; n++) expect((await call(room("name"), "POST", peter.key, { name: `Peter ${n}` })).status).toBe(200);
    for (const id of ids) expect((await call(room("bot-look"), "POST", peter.key, { id, portrait: PORTRAIT })).status).toBe(200);
  });

  it("keeps a bot's picture and drops a pick it can't read", async () => {
    const peter = await join("Peter");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder", color: "teal", mascotStyle: "icon-11" })).body.bot;
    for (const mascotStyle of ["", "icon-999"]) expect((await call(room("bot-look"), "POST", peter.key, { id: bot.id, mascotStyle, portrait: PORTRAIT })).status).toBe(200);
    expect((await call(room("snapshot?with=bots"), "GET", peter.key)).body.state.teamBots).toEqual([{ id: bot.id, name: "Pete-Coder", color: "teal", owner: peter.id, portrait: PORTRAIT }]);
  });

  it("takes only a WebP picture with its real signature", async () => {
    const peter = await join("Peter");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder" })).body.bot;
    const [prefix, data] = PORTRAIT.split(",") as [string, string];
    const forged = (at: number, value: number) => {
      const bytes = Buffer.from(data, "base64");
      bytes[at] = value;
      return `${prefix},${bytes.toString("base64")}`;
    };
    for (const portrait of [forged(3, 0x44), forged(20, 0xd1), forged(23, 0)]) expect((await call(room("bot-look"), "POST", peter.key, { id: bot.id, portrait })).status).toBe(400);
    expect((await call(room("bot-look"), "POST", peter.key, { id: bot.id, portrait: PORTRAIT })).status).toBe(200);
  });

  it("lets each person bring more than five bots into a room", async () => {
    const peter = await join("Peter");
    for (let n = 1; n <= 7; n++) expect((await call(room("bots"), "POST", peter.key, { name: `Bot ${n}` })).status).toBe(200);
    expect((await call(room("snapshot?with=bots"), "GET", peter.key)).body.state.teamBots).toHaveLength(7);
  });

  it("leaves a people-only room people-only", async () => {
    group = store.createGroup("Crew", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Crew").id }) as HostedGroup;
    const peter = await join("Peter");
    expect((await call(room("bots"), "POST", peter.key, { name: "Pete-Coder" })).status).toBe(200);
    expect(peopleOnlyRoom(group.hosted.roomId)).toBe(true);
    expect(store.group(group.id)?.memberIds).toEqual([]);
  });

  it("posts a bot answer only for its owner, as a bot line with no ask", async () => {
    const peter = await join("Peter");
    const mina = await join("Mina");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder", color: "teal" })).body.bot;
    const asked = (await call(room("send"), "POST", peter.key, { text: "@Pete-Coder chart this" })).body.entry;
    expect((await call(room("bot-send"), "POST", mina.key, { botId: bot.id, text: "not mine" })).status).toBe(403);
    const posted = await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: "Here's the chart.", replyToId: asked.id, sendId: "s".repeat(24) });
    expect(posted.status).toBe(200);
    expect(posted.body.entry).toMatchObject({ author: { kind: "bot", id: bot.id, name: "Pete-Coder", owner: peter.id }, text: "Here's the chart.", replyToId: asked.id });
    const again = await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: "Here's the chart.", replyToId: asked.id, sendId: "s".repeat(24) });
    expect(again.body.entry.id).toBe(posted.body.entry.id);
    expect(recentRoomEntries(group.hosted.roomId, 10)).toHaveLength(2);
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running"])).toEqual([]);
    expect(store.messagesFor(group.threadId).at(-1)).toMatchObject({ role: "bot", from: { botId: bot.id, name: "Pete-Coder", color: "teal" } });
    // a person's copies go behind links in their own bot's line only
    const { entry } = (await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: "[plan](C:/w/plan.md)", sendId: "p".repeat(24) })).body;
    const save = (owner: string) => saveRoomStream(Readable.from([Buffer.from("# Plan")]), 6, group.hosted.roomId, { owner, name: "plan.md", uploadId: "u".repeat(24) });
    const [own, hers] = [await save(peter.id), await save(mina.id)];
    const link = (key: string, id: string, href = "C:/w/plan.md") => call(room("bot-links"), "POST", key, { entryId: entry.id, links: { [href]: id } });
    expect((await link(mina.key, hers.id)).status).toBe(403);
    expect((await link(peter.key, hers.id)).status).toBe(404);
    expect((await link(peter.key, own.id, "C:/w/other.md")).status).toBe(400);
    expect(store.messagesFor(group.threadId).at(-1)?.roomLinks).toBeUndefined();
    expect((await link(peter.key, own.id)).status).toBe(200);
    expect(store.messagesFor(group.threadId).at(-1)?.roomLinks).toEqual({ "C:/w/plan.md": own });
    // the host's own bot posting from the owner's other PC links its files the same way
    configureRoomDoor({ store, hostName: () => "Edward", botSyncId: () => "sync-1" });
    const db = new DatabaseSync(path.join(DATA_DIR, "rooms.db"));
    db.prepare("INSERT INTO room_host_seats (room_id, person_id, host_name) VALUES (?, ?, 'Edward')").run(group.hosted.roomId, mina.id);
    db.close();
    const other = (await call(room("bot-send"), "POST", mina.key, { botId: wink, syncId: "sync-1", text: "[plan](C:/w/plan.md)", sendId: "w".repeat(24) })).body.entry;
    const put = (key: string, id: string) => call(room("bot-links"), "POST", key, { entryId: other.id, links: { "C:/w/plan.md": id } });
    expect((await put(peter.key, own.id)).status).toBe(403);
    expect((await put(mina.key, hers.id)).status).toBe(200);
    expect(store.messagesFor(group.threadId).at(-1)?.roomLinks).toEqual({ "C:/w/plan.md": hers });
    // a line a webhook started, one quoting it, and one from a Wink too old to say, all wake bots that share nothing
    const says = async (body: object) => (await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: "Done.", ...body })).body.entry;
    const hook = await says({ unshared: true });
    const lines = [hook, await says({}), await says({ unshared: false, replyToId: hook.id }), await says({ unshared: false })];
    expect(lines.map((line) => line.unshared)).toEqual([true, true, true, undefined]);
  });

  it("refuses a teammate's copy behind a name every object has", async () => {
    const peter = await join("Peter");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder" })).body.bot;
    const names = ["__proto__", "constructor", "toString"];
    const { entry } = (await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: names.map((name) => `[x](${name})`).join(" "), sendId: "o".repeat(24) })).body;
    const file = await saveRoomStream(Readable.from([Buffer.from("odd")]), 3, group.hosted.roomId, { owner: peter.id, name: "odd.txt", uploadId: "o".repeat(24) });
    for (const name of names) expect((await call(room("bot-links"), "POST", peter.key, { entryId: entry.id, links: { [name]: file.id } })).status).toBe(400);
    expect(store.messagesFor(group.threadId).at(-1)?.roomLinks).toBeUndefined();
  });

  it("reads a bot's line for links once for its 20 files, off the server's thread", async () => {
    const peter = await join("Peter");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder" })).body.bot;
    const names = Array.from({ length: 20 }, (_, at) => `C:/w/part-${at}.csv`);
    const { entry } = (await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: names.map((name) => `[part](${name})`).join(" "), sendId: "q".repeat(24) })).body;
    vi.clearAllMocks();
    const asked = vi.spyOn(Worker.prototype, "postMessage");
    for (const [at, name] of names.entries()) {
      const file = await saveRoomStream(Readable.from([Buffer.from("a,b")]), 3, group.hosted.roomId, { owner: peter.id, name: `part-${at}.csv`, uploadId: String(at).padEnd(24, "u") });
      expect((await call(room("bot-links"), "POST", peter.key, { entryId: entry.id, links: { [name]: file.id } })).status).toBe(200);
    }
    expect(Object.keys(store.messagesFor(group.threadId).at(-1)!.roomLinks!)).toEqual(names);
    expect(markdownPictureTargets).not.toHaveBeenCalled();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("wakes a host bot once for a bot line that @'s it, even when the post is retried", async () => {
    const peter = await join("Peter");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder" })).body.bot;
    const body = { botId: bot.id, text: "@Wink Peter is free Sat after 7. What works for Edward?", sendId: "t".repeat(24) };
    const posted = await call(room("bot-send"), "POST", peter.key, body);
    expect((await call(room("bot-send"), "POST", peter.key, body)).body.entry.id).toBe(posted.body.entry.id);
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running"])).toEqual([expect.objectContaining({ botId: wink, asker: { kind: "person", id: peter.id }, entryId: posted.body.entry.id })]);
  });

  it("never wakes the host's only bot for a teammate's bot name or a reply to its line", async () => {
    const peter = await join("Peter");
    const mina = await join("Mina");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder" })).body.bot;
    expect(hostedSend(group, { kind: "person", id: mina.id }, "@Pete-Coder can you help").ask).toBeNull();
    const asked = hostedSend(group, { kind: "person", id: peter.id }, "@pete-coder chart it").entry;
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running"])).toEqual([]);
    const answer = (await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: "done", replyToId: asked.id })).body.entry;
    expect(hostedSend(group, { kind: "person", id: mina.id }, "thanks", answer.id).ask).toBeNull();
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running"])).toEqual([]);
  });

  it("lets the owner or the host remove a bot, and Remove takes a person's bots with them", async () => {
    const peter = await join("Peter");
    const mina = await join("Mina");
    const one = (await call(room("bots"), "POST", peter.key, { name: "One" })).body.bot;
    const two = (await call(room("bots"), "POST", peter.key, { name: "Two" })).body.bot;
    const minas = (await call(room("bots"), "POST", mina.key, { name: "Mini" })).body.bot;
    expect((await call(room(`bots/${minas.id}/remove`), "POST", peter.key, {})).status).toBe(404);
    expect((await call(room(`bots/${one.id}/remove`), "POST", peter.key, {})).status).toBe(200);
    expect(removeRoomTeamBot(group.hosted.roomId, two.id)).toBe(true);
    expect((await call(room("bot-send"), "POST", peter.key, { botId: two.id, text: "still here?" })).status).toBe(403);
    expect(removeRoomPerson(group.hosted.roomId, mina.id)).toBe(true);
    expect((await call(room("bot-send"), "POST", mina.key, { botId: minas.id, text: "hi" })).status).toBe(401);
    expect((await call(room("snapshot"), "GET", peter.key)).body.state.teamBots).toEqual([]);
  });
});

// The guest schemas exactly as 1.0.256 and the last pre-bots build parse them.
const id = z.string().regex(/^[\w-]{1,64}$/);
const name = z.string().max(200);
const person = z.object({ id, name });
const v256 = (() => {
  const entry = z.object({ seq: z.number().int().positive(), id, at: z.number(), author: z.object({ kind: z.enum(["host", "person", "bot"]), id, name }), text: z.string().max(20_000), replyToId: id.optional() });
  const state = z.object({
    version: z.number().int().nonnegative(), roomName: z.string().max(200), instructions: z.string().max(20_000), host: name, me: person,
    people: z.array(person).max(100), bots: z.array(z.object({ id, name, color: z.string().max(64) })).max(100).default([]),
  });
  return { snapshot: z.object({ head: z.number().int().nonnegative(), entries: z.array(entry).max(1_000), state }), frame: z.discriminatedUnion("kind", [z.object({ kind: z.literal("entry"), entry }), z.object({ kind: z.literal("state"), state })]) };
})();
const preBots = (() => {
  const entry = z.object({ seq: z.number().int().positive(), id, at: z.number(), author: z.object({ kind: z.enum(["host", "person"]), id, name }), text: z.string().max(20_000), replyToId: id.optional() });
  const state = z.object({ version: z.number().int().nonnegative(), roomName: z.string().max(200), instructions: z.string().max(20_000), host: name, me: person, people: z.array(person).max(100) });
  return { snapshot: z.object({ head: z.number().int().nonnegative(), entries: z.array(entry).max(1_000), state }), frame: z.discriminatedUnion("kind", [z.object({ kind: z.literal("entry"), entry }), z.object({ kind: z.literal("state"), state })]) };
})();

describe("old Wink opens a room with a teammate's bot", () => {
  async function seeded() {
    const peter = await join("Peter");
    const old = await join("Sora");
    const bot = (await call(room("bots"), "POST", peter.key, { name: "Pete-Coder", color: "teal" })).body.bot;
    const asked = (await call(room("send"), "POST", peter.key, { text: "@Pete-Coder chart this" })).body.entry;
    await call(room("bot-send"), "POST", peter.key, { botId: bot.id, text: "Here's the chart.", replyToId: asked.id });
    return { old, bot };
  }

  it("loads the snapshot and stream on 1.0.256 as a plain bot line", async () => {
    const { old, bot } = await seeded();
    const snapshot = v256.snapshot.parse((await call(room("snapshot?with=bots"), "GET", old.key)).body);
    expect(snapshot.entries.at(-1)!.author).toEqual({ kind: "bot", id: bot.id, name: "Pete-Coder" });
    expect(snapshot.state).not.toHaveProperty("teamBots");
    const stream = await frames(room("stream?after=0&with=bots"), old.key);
    const parsed = stream.flatMap((frame) => {
      const result = v256.frame.safeParse(frame);
      return result.success ? [result.data] : (frame as { kind: string }).kind === "entry" || (frame as { kind: string }).kind === "state" ? [null] : [];
    });
    expect(parsed).not.toContain(null);
    expect(parsed.some((frame) => frame?.kind === "entry" && frame.entry.author.id === bot.id)).toBe(true);
  });

  it("loads the snapshot and stream before bots in rooms as a person line", async () => {
    const { old, bot } = await seeded();
    const snapshot = preBots.snapshot.parse((await call(room("snapshot"), "GET", old.key)).body);
    expect(snapshot.entries.at(-1)!.author).toEqual({ kind: "person", id: `bot-${bot.id}`, name: "Pete-Coder" });
    expect(`bot-${bot.id}`).toMatch(/^[\w-]{1,64}$/);
    const stream = await frames(room("stream?after=0"), old.key);
    const parsed = stream.flatMap((frame) => ["entry", "state"].includes((frame as { kind: string }).kind) ? [preBots.frame.safeParse(frame).success] : []);
    expect(parsed).toEqual([true, true, true]);
  });
});
