import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { PHONE_RELAY_OFF } from "../../shared/relay-protocol.ts";
import { DATA_DIR } from "../config.ts";
import { addTeamBot } from "./team-bots.ts";
import { createGroupRoutes, groupEdits } from "../group-routes.ts";
import { json } from "../http-helpers.ts";
import { requestError } from "../request-error.ts";
import { SendSequencer } from "../send-idempotency.ts";
import { PhoneAccess } from "../phone-access.ts";
import { requestCredentials, roomDoorPath } from "../phone-auth.ts";
import { isRelayRequest, markRelaySocket } from "../phone-relay/via.ts";
import { apiRequestAuthorized } from "../remote-access.ts";
import { Store } from "../store.ts";
import { askById, closeAsksDb, configureRoomAsks, readOnlyAskTurn, roomAsks, roomAskHooks, settleAsk, startAsk, type HostedGroup, type RoomAskDeps } from "./asks.ts";
import { appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries, roomBotEntries, roomPeople, roomsDatabase, stopRoom } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, removeRoomPerson, removeRoomTeamBot, roomCouncilsChanged } from "./door.ts";
import * as roomDoor from "./door.ts";
import { broadcastDoorDeleted, broadcastDoorEntry, ENDED_FLUSH_MS, endDoorPerson, goLive, HEARTBEAT_MS, MAX_BACKLOG_BYTES, openDoorStream, setTeamBotsWorking, teamBotsWorking, teamBotTurns, writeFrame, type DoorFrame } from "./door-streams.ts";
import { deleteRoomFile, saveRoomStream } from "./files.ts";
import { hostedRoomView } from "./guards.ts";
import { closeInvitesDb, createInvite, joinRoom, ownerRoomCode, revokeGuestKeys, roomCode, roomInvites, shortRoomCode } from "./invites.ts";
import type { LiveCouncil } from "../../shared/council.ts";
import { writeRoomEntry } from "./mirror.ts";
import { publishTurnAnswer } from "./multiplayer.ts";
import { createPeopleOnlyRoom, peopleOnlyRoom } from "./people-only.ts";
import { RoomReplies } from "./question-replies.ts";
import { hostedSend, stopBotChain } from "./send.ts";
import { linkRoomFiles, unlinkRoomFile } from "./shared-links.ts";
import { deferred } from "../testing/fragile.ts";
import { removeTestData } from "../testing/test-home.ts";
import { setTestTime } from "../testing/test-time.ts";

const HOST = "abcdefghijklmnop.wink.test";
const ORIGIN = `https://${HOST}`;
const PEER = "203.0.113.7";
let peer = PEER;
const COMMS = "c".repeat(48);
const REMOTE_KEY = "a".repeat(64);
const MINUTE = 60_000;

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: any;
}

let relayServer: Server;
let localServer: Server;
let access: PhoneAccess;
let store: Store;
let deps: RoomAskDeps;
let engine: Record<"sendTurn" | "generateText" | "generateReview" | "answerWords", ReturnType<typeof vi.fn>>;
const reached: string[] = [];

/** The order of checks in server/index.ts, around fake routes. */
async function app(req: IncomingMessage, res: ServerResponse) {
  const relay = isRelayRequest(req);
  let phone = null;
  if (relay) {
    const gate = await access.gate(req, res);
    if (gate.handled) return;
    phone = gate.phone;
  }
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const method = req.method ?? "GET";
  const credentials = requestCredentials(relay, phone !== null, req.headers.authorization === `Bearer ${COMMS}`, REMOTE_KEY);
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!relay && roomDoorPath(path)) return reply(404, { error: "not found" });
  if (path.startsWith("/api/") && !(method === "GET" && path === "/api/health") && !credentials.phoneSession && !apiRequestAuthorized(credentials.bearerOk, req.headers.cookie, credentials.remoteKey, path)) {
    return reply(401, { error: "unauthorized" });
  }
  if (await access.handle(req, res, path, method, credentials.bearerOk)) return;
  reached.push(path);
  reply(200, { reached: path, phone: phone !== null });
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

let clock = Date.now();
let relayPort = 0;
let localPort = 0;

function call(path: string, init: { method?: string; headers?: Record<string, string | undefined>; body?: string | Buffer; key?: string; local?: boolean; agent?: Agent } = {}): Promise<Reply> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = init.local ? { host: "127.0.0.1" } : { host: HOST, ...(method === "POST" ? { origin: ORIGIN } : {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  for (const [name, value] of Object.entries(init.headers ?? {})) {
    if (value === undefined) delete headers[name];
    else headers[name] = value;
  }
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: init.local ? localPort : relayPort, method, path, headers, agent: init.agent ?? false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

const post = (path: string, body: unknown, init: Parameters<typeof call>[1] = {}) => call(path, { ...init, method: "POST", body: JSON.stringify(body) });

interface Stream {
  status: number;
  id?: string;
  frames: DoorFrame[];
  pings: number;
  closed: Promise<void>;
  until(test: (frames: DoorFrame[]) => boolean): Promise<DoorFrame[]>;
  close(): void;
}

/** Drops `reactions`, `links` and `councils` frames unless asked, so order checks read as before. */
function openStream(roomId: string, key: string, after: number | string, withReactions = false, withStatus = false, headers = {}): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: relayPort, path: `/room/v1/rooms/${roomId}/stream?after=${after}`, headers: { host: HOST, authorization: `Bearer ${key}`, ...headers }, agent: false }, (res) => {
      const stream: Stream = {
        status: res.statusCode ?? 0,
        id: res.headers["x-orbit-stream"]?.toString(),
        frames: [],
        pings: 0,
        closed: new Promise((done) => res.on("close", () => done())),
        until: (test) => new Promise((done, fail) => {
          const check = () => {
            if (!test(stream.frames)) return;
            res.off("data", check);
            done(stream.frames);
          };
          res.on("data", check);
          void stream.closed.then(() => (test(stream.frames) ? done(stream.frames) : fail(new Error(`stream closed: ${JSON.stringify(stream.frames)}`))));
          setImmediate(check);
        }),
        close: () => req.destroy(),
      };
      let text = "";
      res.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        let cut: number;
        while ((cut = text.indexOf("\n\n")) >= 0) {
          const block = text.slice(0, cut);
          text = text.slice(cut + 2);
          if (block.startsWith(": ")) stream.pings += 1;
          else if (block.startsWith("data: ")) {
            const frame = JSON.parse(block.slice(6)) as DoorFrame;
            if ((withReactions || !["reactions", "links", "councils"].includes(frame.kind)) && (withStatus || frame.kind !== "status")) stream.frames.push(frame);
          }
        }
      });
      res.on("error", () => {});
      resolve(stream);
    });
    req.on("error", reject);
    req.end();
  });
}

/** Closes a stream and gives the server a beat to see it go. */
async function shut(stream: Stream): Promise<void> {
  stream.close();
  await stream.closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const kinds = (frames: DoorFrame[]) => frames.map((frame) => (frame.kind === "entry" ? `entry:${frame.entry.text}` : frame.kind));

function peopleRoom(name = "Team"): HostedGroup {
  return store.createGroup(name, [], false, undefined, undefined, { roomId: createPeopleOnlyRoom(name).id }) as HostedGroup;
}

function code(group: HostedGroup, name: string): { code: string; inviteId: string; secret: string } {
  const { invite, secret } = createInvite(group.hosted.roomId, name, ["Edward"]);
  return { code: `wkr1:${HOST}:${invite.id}.${secret}`, inviteId: invite.id, secret };
}

async function joined(group: HostedGroup, name: string): Promise<{ key: string; personId: string }> {
  const res = await post("/room/v1/join", { code: code(group, name).code });
  expect(res.status).toBe(200);
  return { key: res.body.key, personId: res.body.person.id };
}

const hostSays = (group: HostedGroup, text: string) => appendRoomEntry(group.hosted.roomId, { author: { kind: "host", id: "host", name: "Edward" }, text });

const close = () => {
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  relayServer = createServer((req, res) => {
    void app(req, res).catch(error => {
      const failure = requestError(error);
      json(res, failure.status, failure.body);
    });
  });
  relayServer.on("connection", markRelaySocket);
  localServer = createServer(app);
  relayPort = await listen(relayServer);
  localPort = await listen(localServer);
  const relay = { status: () => ({ ...PHONE_RELAY_OFF, state: "connected" as const, host: HOST }), stop: async () => {} };
  access = new PhoneAccess({
    dataDir: DATA_DIR,
    env: {},
    staticDir: null,
    config: () => ({ base: "wink.test", enabled: true }),
    saveEnabled: () => {},
    start: () => relay,
    loadClient: async () => ({ start: () => relay, enroll: async () => {}, googleEnroll: async () => ({ ok: true }), peer: () => peer }),
    room: handleRoomDoor,
  });
  await access.start(app);
});

afterAll(async () => {
  await access.stop();
  for (const server of [relayServer, localServer]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.useRealTimers();
});

beforeEach(() => {
  close();
  // Monotonic, so a test that swaps fake timers can't move the limiters' clock back.
  clock = Math.max(clock, Date.now()) + 5 * MINUTE;
  setTestTime(clock);
  removeTestData(DATA_DIR);
  reached.length = 0;
  peer = PEER;
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  engine = { sendTurn: vi.fn(), generateText: vi.fn(), generateReview: vi.fn(), answerWords: vi.fn() };
  deps = {
    store,
    hostName: () => "Edward",
    instance: vi.fn(() => ({ ...engine, adapter: { sendTurn: engine.sendTurn } }) as never),
    dispatch: vi.fn(),
    stopTurn: vi.fn(async () => {}),
    endSession: vi.fn(async () => {}),
  };
  roomAskHooks.words = vi.fn();
  configureRoomAsks(deps);
  configureRoomDoor({ store, hostName: () => "Edward" });
});

afterEach(() => {
  delete roomAskHooks.words;
  vi.restoreAllMocks();
  relayServer.closeAllConnections();
  close();
});

describe("door routes", () => {
  it("keeps receipts for 40 concurrent helpers separate from presence updates", async () => {
    const group = peopleRoom();
    const owner = await joined(group, "Mina");
    const path = `/room/v1/rooms/${group.hosted.roomId}`;
    const auth = { key: owner.key };
    const botId = (await post(path + "/bots", { name: "Pixel", color: "blue" }, auth)).body.bot.id;
    const send = (helper: { jobId: string; pc: string } | { pane: string; run: string; event: string; code?: number }) =>
      post(path + "/status", { helper: { botId, ...helper } }, auth);
    const receipts = [];
    for (let i = 0; i < 40; i++) {
      const claimed = await send({ jobId: "job-" + i, pc: "Home" });
      expect(claimed.status).toBe(200);
      receipts.push({ pane: i.toString(16).padStart(64, "0"), run: claimed.body.run });
    }
    for (const event of ["start", "pulse", "pulse", "exit"]) {
      for (const receipt of receipts) {
        expect((await send({ ...receipt, event, code: event === "exit" ? 0 : undefined })).status).toBe(200);
      }
    }
    expect((await post(path + "/status", { working: [botId] }, auth)).status).toBe(200);
  });

  it("keeps 221 active helpers and the last 20 authorized finishes after an owner leaves", async () => {
    const { sharedHelpers, roomHelpers } = await import("./door.ts");
    const { addTeamBot, removeTeamBot } = await import("./team-bots.ts");
    const group = peopleRoom();
    const roomId = group.hosted.roomId;
    const other = peopleRoom("Other");
    const mina = await joined(group, "Mina");
    const dan = await joined(group, "Daniel");
    const owner = { roomId, personId: mina.personId, botId: addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id };
    const gone = { roomId, personId: dan.personId, botId: addTeamBot(roomId, dan.personId, "Old", "pink", []).id };
    const jobs = roomHelpers();
    const finish = (seat: typeof owner, id: string) => {
      jobs.reserve(seat, id, "Home");
      jobs.take(seat, id);
      jobs.started(seat, id);
      jobs.exited(seat, id, 0);
    };
    for (let i = 0; i < 221; i++) jobs.reserve(owner, "active-" + i, "Home");
    for (let i = 0; i < 23; i++) finish(owner, "done-" + i);
    setTestTime(clock + 100);
    for (let i = 0; i < 230; i++) jobs.reserve(gone, "hidden-" + i, "Away");
    for (let i = 0; i < 25; i++) finish(gone, "left-" + i);
    removeTeamBot(roomId, gone.botId);
    const rows = sharedHelpers(roomId);
    expect(rows.filter(row => row.state === "queued")).toHaveLength(221);
    expect(rows.filter(row => row.state === "done")).toHaveLength(20);
    expect(rows.every(row => row.botId === owner.botId)).toBe(true);
    expect(sharedHelpers(other.hosted.roomId)).toEqual([]);
    const lookup = (id: string) => post(`/room/v1/rooms/${roomId}/status`, { helper: { botId: owner.botId, lookup: id } }, { key: mina.key });
    for (const id of ["active-99", "done-9"]) {
      expect((await lookup(id)).body.helpers).toEqual([expect.objectContaining({ id, pc: "Home" })]);
    }
    expect((await lookup("left-1")).body.helpers).toEqual([]);
    const stream = await openStream(roomId, mina.key, 0, false, true);
    try {
      const frames = await stream.until(all => all.some(f => f.kind === "status" && f.helpers?.length));
      await stream.until(all => all.flatMap(f => f.kind === "status" ? f.helpers ?? [] : []).length === 241);
      for (const frame of frames) if (frame.kind === "status") expect(frame.helpers?.length ?? 0).toBeLessThanOrEqual(200);
    } finally { await shut(stream); }
  });

  it("delivers a member's Home rounds to this room only and rejects other senders", async () => {
    const { sharedHelpers } = await import("./door.ts");
    const group = peopleRoom();
    const room = group.hosted.roomId;
    const other = peopleRoom("Other");
    const owner = await joined(group, "Mina");
    const peer = await joined(group, "Daniel");
    const stranger = await joined(other, "Pat");
    const path = `/room/v1/rooms/${room}`;
    const added = await post(path + "/bots", { name: "Pixel", color: "blue" }, { key: owner.key });
    const botId = added.body.bot.id;
    const status = (key: string, helper: object) => post(path + "/status", { helper: { botId, ...helper } }, { key });
    const first = { jobId: "one", pc: "Home" };
    expect((await status(peer.key, first)).status).toBe(403);
    expect((await status(stranger.key, first)).status).not.toBe(200);
    const previous = (await status(owner.key, first)).body.run;
    const release = { jobId: first.jobId, release: previous };
    expect((await status(peer.key, release)).status).toBe(403);
    expect((await status(owner.key, release)).status).toBe(200);
    const { run } = (await status(owner.key, first)).body;
    expect(run).toBeTruthy();
    expect(run).not.toBe(previous);
    expect((await status(owner.key, release)).status).toBe(409);
    const receipt = { pane: "a".repeat(64), run };
    expect((await status(owner.key, { ...receipt, event: "start" })).status).toBe(200);
    expect((await status(owner.key, { jobId: first.jobId, release: run })).status).toBe(409);
    expect((await status(owner.key, { jobId: "two", pc: "Home", after: "one" })).body.helpers[0].state).toBe("queued");
    const stream = await openStream(room, peer.key, 0, false, true);
    try {
      await stream.until(frames => frames.some(f => f.kind === "status" && f.helpers?.some(j => j.state === "working")));
      const exit = { ...receipt, event: "exit", code: 0 };
      expect((await status(peer.key, exit)).status).toBe(403);
      expect((await status(owner.key, exit)).status).toBe(200);
      await stream.until(frames => frames.some(f => f.kind === "status" && f.helpers?.some(j => j.state === "done")));
      const rows = sharedHelpers(room);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ botId, pc: "Home", state: "done", id: "one" }),
        expect.objectContaining({ botId, pc: "Home", state: "queued", id: "two" }),
      ]));
      expect(sharedHelpers(other.hosted.roomId)).toEqual([]);
      expect(sharedHelpers(room, "unrelated")).toEqual([]);
      expect(JSON.stringify(stream.frames)).not.toContain(run);
      expect(JSON.stringify(stream.frames)).not.toContain(receipt.pane);
      expect((await status(owner.key, first)).body.run).toBeUndefined();
    } finally {
      await shut(stream);
    }
  });

  it("shares only the picture id and pushes replacement and removal to both guests", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const daniel = await joined(group, "Daniel");
    const first = await openStream(group.hosted.roomId, mina.key, 0);
    const second = await openStream(group.hosted.roomId, daniel.key, 0);
    try {
      store.patchGroup(group.id, { picture: "P".repeat(24) } as never);
      const snapshot = await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key });
      expect(snapshot.body.state.picture).toBe("P".repeat(24));
      for (const stream of [first, second]) {
        await stream.until((frames) => frames.some((frame) => frame.kind === "state" && (frame.state as any).picture === "P".repeat(24)));
        expect(Buffer.byteLength(JSON.stringify(stream.frames))).toBeLessThan(256 * 1024);
      }
      store.patchGroup(group.id, { picture: undefined } as never);
      for (const stream of [first, second]) await stream.until((frames) => frames.filter((frame) => frame.kind === "state").length >= 3);
      expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key })).body.state).not.toHaveProperty("picture");
    } finally {
      await shut(first);
      await shut(second);
    }
  });

  it("answers 404 for every path it does not list, before reading a key", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const misses: Array<[string, string]> = [
      ["GET", "/room"], ["GET", "/room/"], ["GET", "/room/v1"], ["POST", "/room/v2/join"], ["GET", "/room/v1/join"],
      ["GET", `/room/v1/rooms/${id}`], ["GET", `/room/v1/rooms/${id}/other`], ["GET", `/room/v1/rooms/${id}/snapshot/x`],
      ["POST", `/room/v1/rooms/${id}/snapshot`], ["POST", `/room/v1/rooms/${id}/stream`], ["GET", `/room/v1/rooms/${id}/send`],
      ["GET", `/room/v1/rooms/${id}/leave`], ["GET", `/room/v1/rooms/${id}/asks/a1/cancel`], ["POST", `/room/v1/rooms/${id}/asks/a1`],
      ["HEAD", `/room/v1/rooms/${id}/snapshot`], ["GET", "/room/v1/rooms/a.b/snapshot"],
    ];
    for (const [method, path] of misses) expect([method, path, (await call(path, { method })).status]).toEqual([method, path, 404]);
    expect((await call(`/room/v1/rooms/${id}/snapshot`)).status).toBe(401);
    expect(reached).toEqual([]);
  });

  it("lets a guest join with no team rooms switch in config", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key })).status).toBe(200);
  });

  it("is 404 on loopback", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    for (const path of ["/room", "/room/v1/join", `/room/v1/rooms/${group.hosted.roomId}/snapshot`]) {
      expect((await call(path, { local: true, key })).status).toBe(404);
      expect((await post(path, { code: code(group, `x${path.length}`).code }, { local: true })).status).toBe(404);
    }
    expect(reached).toEqual([]);
  });

  it("keeps the original group's message ids private to owner seats", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Guest");
    const body = { groupId: group.id, threadId: group.threadId, ids: ["line"] };
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/carried`, body, { key })).status).toBe(403);
  });

  it("needs the relay Host, and this relay's Origin on every POST", async () => {
    const group = peopleRoom();
    const invite = code(group, "Mina");
    expect((await post("/room/v1/join", { code: invite.code }, { headers: { origin: undefined } })).body).toEqual({ error: "forbidden: origin required" });
    expect((await post("/room/v1/join", { code: invite.code }, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await post("/room/v1/join", { code: invite.code }, { headers: { origin: `http://${HOST}` } })).status).toBe(403);
    expect((await post("/room/v1/join", { code: invite.code }, { headers: { host: "other1234567890a.wink.test" } })).status).toBe(403);
    expect(roomPeople(group.hosted.roomId)).toEqual([]);
    const { key } = await joined(group, "Joon");
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "hi" }, { key, headers: { origin: undefined } })).status).toBe(403);
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/leave`, {}, { key, headers: { origin: "null" } })).status).toBe(403);
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key })).status).toBe(200);
  });

  it("serves a hosted group with bots, and nothing for a room no group hosts", async () => {
    const botRoom = store.createGroup("Bots", [], false, undefined, undefined, { roomId: createRoom("Bots").id }) as HostedGroup;
    expect((await post("/room/v1/join", { code: code(botRoom, "Mina").code })).status).toBe(200);
    expect(roomPeople(botRoom.hosted.roomId).map((person) => person.name)).toEqual(["Mina"]);
    const loose = createRoom("Loose");
    const { invite, secret } = createInvite(loose.id, "Joon", ["Edward"]);
    expect(await post("/room/v1/join", { code: `wkr1:${HOST}:${invite.id}.${secret}` })).toMatchObject({ status: 404, body: { error: "no-invite" } });
    expect(roomInvites(loose.id).map((row) => row.id)).toEqual([invite.id]);
  });
});

describe("short codes", () => {
  it("joins with a live short code and hands back the long one", async () => {
    const group = peopleRoom();
    await shortRoomCode(group.hosted.roomId, async () => ({ code: "ABCDEF", exp: Date.now() + MINUTE }));
    const long = roomCode(group.hosted.roomId);
    const res = await post("/room/v1/join", { code: "abcdef", name: "Mina", device: "pc-mina-0123456789abcdef" });
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(`wkr1:${HOST}:${long.id}.${long.secret}`);
  });

  it("joins with an 8-character short code", async () => {
    const group = peopleRoom();
    await shortRoomCode(group.hosted.roomId, async () => ({ code: "ABCDEFGH", exp: Date.now() + MINUTE }));
    const res = await post("/room/v1/join", { code: "abcdefgh", name: "Mina", device: "pc-mina-0123456789abcdef" });
    expect(res.status).toBe(200);
    expect(roomPeople(group.hosted.roomId).map((person) => person.name)).toEqual(["Mina"]);
  });

  it("gives a fresh short-code joiner read-only bot turns until the host lets them make bots work", async () => {
    const wink = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
    const group = store.createGroup("Team", [wink], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
    await shortRoomCode(group.hosted.roomId, async () => ({ code: "ABCDEFGH", exp: Date.now() + MINUTE }));
    const res = await post("/room/v1/join", { code: "ABCDEFGH", name: "Mina", device: "pc-mina-0123456789abcdef" });
    expect(res.status).toBe(200);
    expect(roomPeople(group.hosted.roomId).find((person) => person.id === res.body.person.id)?.works).toBe(false);
    const { ask } = hostedSend(group, { kind: "person", id: res.body.person.id }, "@Wink fix the build");
    expect(startAsk(ask!.id)).toBe(true);
    expect(readOnlyAskTurn(group.hosted.roomId, group.threadId, wink)).toBe(true);
  });

  it("refuses an unknown short code as no invite", async () => {
    peopleRoom();
    const res = await post("/room/v1/join", { code: "GHJKLM", name: "Mina", device: "pc-mina-0123456789abcdef" });
    expect(res).toMatchObject({ status: 404, body: { error: "no-invite" } });
  });
});

describe("a shared bot group", () => {
  const newBot = (name: string) => store.patchBot(store.createBot().id, { name })!;
  const crew = (botIds: string[]) => store.createGroup("Crew", botIds, false, undefined, undefined, { roomId: createRoom("Crew").id }) as HostedGroup;
  const botSays = (group: HostedGroup, bot: { id: string; name: string }, text: string, replyToId?: string) =>
    appendRoomEntry(group.hosted.roomId, { author: { kind: "bot", id: bot.id, name: bot.name }, text, ...(replyToId ? { replyToId } : {}) });
  const alias = (bot: { id: string; name: string }) => ({ kind: "person", id: `bot-${bot.id}`, name: bot.name });

  it("never gives a guest a bot's name by room code or rename", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    const shared = roomCode(group.hosted.roomId);
    const first = await post("/room/v1/join", { code: `wkr1:${HOST}:${shared.id}.${shared.secret}`, name: "wink", device: "pc-wink-0123456789abcdef" });
    expect(first.body.person.name).toBe("wink 2");
    const mina = await joined(group, "Mina");
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/name`, { name: "Wink" }, { key: mina.key })).body).toEqual({ name: "Wink 3" });
  });

  it("gives older guests a person alias for each bot line, newer guests the bot, and both the roster", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    store.patchGroup(group.id, { bulletin: "Ship it" });
    const { key } = await joined(group, "Mina");
    const hi = hostSays(group, "hi");
    const reply = botSays(group, wink, "on it", hi.id);
    const path = `/room/v1/rooms/${group.hosted.roomId}/snapshot`;
    const old = (await call(path, { key })).body;
    const fresh = (await call(`${path}?with=bots`, { key })).body;
    const wire = { seq: reply.seq, id: reply.id, at: reply.at, text: "on it", replyToId: hi.id };
    expect(old.entries[1]).toEqual({ ...wire, author: alias(wink) });
    expect(fresh.entries[1]).toEqual({ ...wire, author: { kind: "bot", id: wink.id, name: "Wink" } });
    expect(old.entries[0]).toEqual(fresh.entries[0]);
    for (const body of [old, fresh]) {
      expect(body.state).toMatchObject({ instructions: "Ship it", bots: [{ id: wink.id, name: "Wink", color: wink.color }] });
    }
  });

  it("serializes replay, held and live frames per viewer", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    const { key } = await joined(group, "Mina");
    botSays(group, wink, "replayed");
    const old = await openStream(group.hosted.roomId, key, 0);
    const fresh = await openStream(group.hosted.roomId, key, "0&with=bots");
    await Promise.all([old.until((frames) => frames.length >= 2), fresh.until((frames) => frames.length >= 2)]);
    writeRoomEntry(store, group, { author: { kind: "bot", id: wink.id, name: "Wink" }, text: "live" });
    const authors = async (stream: Stream) =>
      (await stream.until((frames) => frames.length >= 3)).flatMap((frame) => (frame.kind === "entry" ? [[frame.entry.text, frame.entry.author]] : []));
    expect(await authors(old)).toEqual([["replayed", alias(wink)], ["live", alias(wink)]]);
    expect(await authors(fresh)).toEqual([["replayed", { kind: "bot", id: wink.id, name: "Wink" }], ["live", { kind: "bot", id: wink.id, name: "Wink" }]]);
    for (const stream of [old, fresh]) await shut(stream);
  });

  it("moves the shared state version when the bot roster changes", async () => {
    const wink = newBot("Wink");
    const pip = newBot("Pip");
    const group = crew([wink.id]);
    const { key } = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, key, 0);
    const [first] = await stream.until((frames) => frames.length >= 2);
    store.patchGroup(group.id, { memberIds: [wink.id, pip.id] });
    const frames = await stream.until((all) => all.length >= 3);
    const [before, after] = frames.filter((frame) => frame.kind === "state").map((frame) => frame.state);
    expect(kinds(frames)).toEqual(["state", "steps", "state"]);
    expect(first!.kind).toBe("state");
    expect(after!.version).toBeGreaterThan(before!.version);
    expect(after!.bots.map((bot) => bot.name)).toEqual(["Wink", "Pip"]);
    await shut(stream);
  });

  it("a member's Stop ends the wait for the helpers of their own asks only", async () => {
    const stopHelpers = vi.fn();
    configureRoomDoor({ store, hostName: () => "River", stopHelpers });
    const group = crew([newBot("Wink").id]);
    const { roomId } = group.hosted;
    const ben = await joined(group, "Ben"), cam = await joined(group, "Cam");
    const path = `/room/v1/rooms/${roomId}`;
    const asked = async (by: typeof ben) => {
      const { entry } = (await post(`${path}/send`, { text: "@Wink check it" }, by)).body;
      return roomAsks(roomId, ["held", "queued", "running"]).find((ask) => ask.entryId === entry.id)!.id;
    };
    const his = await asked(ben), hers = await asked(cam);
    expect((await post(`${path}/stop`, { seq: recentRoomEntries(roomId, 1)[0]!.seq, mine: true }, ben)).status).toBe(200);
    expect(stopHelpers).toHaveBeenCalledExactlyOnceWith(group.threadId, expect.any(Function));
    const of = stopHelpers.mock.calls[0]![1];
    expect([of(his), of(hers), of()]).toEqual([true, false, false]);
  });

  it("ends a host bot's helper-wake turn on its member's Stop and leaves it alone on the host's Stop", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    const { roomId } = group.hosted;
    const ben = await joined(group, "Ben"), cam = await joined(group, "Cam");
    const path = `/room/v1/rooms/${roomId}`;
    const { entry: benEntry } = (await post(`${path}/send`, { text: "@Wink check it" }, ben)).body;
    const ask = roomAsks(roomId, ["held", "queued", "running"]).find((each) => each.entryId === benEntry.id)!;
    expect(startAsk(ask.id)).toBe(true);
    expect(settleAsk(ask.id, true)).not.toBeNull();
    const benRow = store.messagesFor(group.threadId).find((row) => row.roomEntryId === benEntry.id)!;
    const { message: hostRow } = writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "River" }, text: "@Wink host turn" });

    let activeLine = benRow.id;
    const turnLine = (slot: string) => slot === group.threadId ? { from: { botId: wink.id }, turnLineId: activeLine } : undefined;
    const interrupted = vi.fn(async () => {});
    const routes = createGroupRoutes({
      store, groupIsWorking: () => true, userName: () => "River", sendSequencer: new SendSequencer(),
      instanceForBot: () => ({ adapter: { interruptTurn: interrupted } }),
      resolveReplyTarget: vi.fn(), cancelGroupTurnOperations: vi.fn(), taskResumes: { forgetThread: vi.fn() },
      bumpTurnEpoch: () => 1, markThreadInterrupted: vi.fn(), flushInterruptedTask: vi.fn(), closeOpenApprovals: vi.fn(),
      releaseInterruptedBot: vi.fn(), publicGroupState: (g: object) => g, broadcast: vi.fn(),
      turnLine,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    configureRoomDoor({ store, hostName: () => "River", stopGroup: routes.stopGroup, stopMember: routes.stopMember, turnLine });

    store.patchGroup(group.id, { busyBotId: wink.id });
    await routes.stopGroup(store.group(group.id)!);
    expect(interrupted).not.toHaveBeenCalled();

    const seq = recentRoomEntries(roomId, 1)[0]!.seq;
    expect((await post(`${path}/stop`, { seq, mine: true }, cam)).status).toBe(200);
    expect(interrupted).not.toHaveBeenCalled();

    expect((await post(`${path}/stop`, { seq, mine: true }, ben)).status).toBe(200);
    expect(interrupted).toHaveBeenCalledTimes(1);

    activeLine = hostRow.id;
    store.patchGroup(group.id, { busyBotId: wink.id });
    await routes.stopGroup(store.group(group.id)!);
    expect(interrupted).toHaveBeenCalledTimes(2);
  });

  it("keeps the working sign in working for a 1.0.371 stream while a helper works, and splits helping for current streams", async () => {
    // as 1.0.371 reads the frame (Zod strips unknown helping)
    const id = z.string().min(1);
    const older = z.object({ kind: z.literal("status"), working: z.array(z.object({ id, since: z.number() })), online: z.array(id), turns: z.array(id).optional() });
    const wink = newBot("Wink");
    configureRoomDoor({ store, hostName: () => "River", helping: () => [{ id: wink.id, since: 5 }] });
    const group = crew([wink.id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const pixel = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const path = `/room/v1/rooms/${roomId}/status`;
    const oldStream = await openStream(roomId, mina.key, "0&with=bots,status", false, true);
    const curStream = await openStream(roomId, mina.key, "0&with=bots,status", false, true, { "x-orbit-room-helping": "1" });
    const helping = (frames: DoorFrame[]) => frames.flatMap((frame) => frame.kind === "status" ? [(frame.helping ?? []).map((bot) => bot.id).join()] : []);
    try {
      expect((await post(path, { working: [], asks: {}, helping: [pixel] }, mina)).status).toBe(200);
      const oldFrames = await oldStream.until((all) => helping(all).at(-1) === `${wink.id},${pixel}`);
      const curFrames = await curStream.until((all) => helping(all).at(-1) === `${wink.id},${pixel}`);
      expect(older.parse(oldFrames.findLast((frame) => frame.kind === "status")).working.map((bot) => bot.id)).toEqual([wink.id, pixel]);
      expect(older.parse(curFrames.findLast((frame) => frame.kind === "status"))).toEqual({ kind: "status", working: [], online: [mina.personId] });
      expect((await post(path, { working: [], asks: {} }, mina)).status).toBe(200);
      await oldStream.until((all) => helping(all).at(-1) === wink.id);
    } finally {
      oldStream.close();
      curStream.close();
      await Promise.all([oldStream.closed, curStream.closed]);
    }
  });

  it("says who has something to stop, and leaves it out when an older PC does not say whom its helper works for", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    const { roomId } = group.hosted;
    const [ana, bo] = [await joined(group, "Ana"), await joined(group, "Bo")];
    const pixel = addTeamBot(roomId, bo.personId, "Pixel", "blue", []).id;
    const says = (personId: string, text: string) => hostedSend(group, { kind: "person", id: personId }, text).entry;
    const build = says(ana.personId, "@Wink build it");
    const ask = roomAsks(roomId, ["queued"])[0]!.id;
    const askers = async () => {
      const stream = await openStream(roomId, ana.key, "0&with=bots,status", false, true);
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "status"));
      await shut(stream);
      return frames.flatMap((frame) => frame.kind === "status" ? [frame.askers] : [])[0];
    };
    const told = async (body: object) => {
      expect((await post(`/room/v1/rooms/${roomId}/status`, body, bo)).status).toBe(200);
      return askers();
    };
    expect(startAsk(ask)).toBe(true);
    settleAsk(ask, true);
    says(bo.personId, "Good morning");
    const chat = roomAsks(roomId, ["queued"])[0]!.id;
    expect(startAsk(chat)).toBe(true);
    settleAsk(chat, true);
    expect(await askers()).toBeUndefined();
    configureRoomDoor({ store, hostName: () => "River", helping: (_group, asks) => { asks.add(ask); return [{ id: wink.id, since: 5 }]; } });
    expect(await askers()).toEqual([ana.personId]);
    expect(await told({ working: [], helping: [pixel] })).toBeUndefined();
    configureRoomDoor({ store, hostName: () => "River" });
    expect(await told({ working: [], helping: [pixel], held: [] })).toEqual([]);
    expect(await told({ working: [], helping: [pixel], held: [build.id] })).toEqual([ana.personId]);
  });

  it("names who has queued asks waiting even while nothing runs between turns", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    store.patchGroup(group.id, { defaultResponder: { kind: "mentions" } });
    const { roomId } = group.hosted;
    const [ana, bo] = [await joined(group, "Ana"), await joined(group, "Bo")];
    const pixel = addTeamBot(roomId, bo.personId, "Pixel", "blue", []).id;
    const says = (personId: string, text: string) => hostedSend(group, { kind: "person", id: personId }, text).entry;
    const askers = async () => {
      const stream = await openStream(roomId, ana.key, "0&with=bots,status", false, true);
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "status"));
      await shut(stream);
      return frames.flatMap((frame) => frame.kind === "status" ? [frame.askers] : [])[0];
    };
    const first = says(ana.personId, "@Wink task 1");
    says(ana.personId, "@Wink task 2");
    says(bo.personId, "just watching");
    expect(roomAsks(roomId, ["queued"]).length).toBeGreaterThanOrEqual(2);
    expect(await askers()).toEqual([ana.personId]);
    for (const ask of roomAsks(roomId, ["queued"])) {
      expect(startAsk(ask.id)).toBe(true);
      settleAsk(ask.id, true);
    }
    expect(await askers()).toBeUndefined();
    expect((await post(`/room/v1/rooms/${roomId}/status`, { working: [], helping: [], held: [first.id] }, bo)).status).toBe(200);
    expect(await askers()).toEqual([ana.personId]);
    expect(pixel).toBeTruthy();
  });

  it("shows every host bot at work, each with its own clock, asker and step", async () => {
    const [atlas, bolt] = [newBot("Atlas"), newBot("Bolt")];
    const group = crew([atlas.id, bolt.id]);
    const { key, personId } = await joined(group, "Mina");
    const long = writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Casey" }, text: "@Atlas edit the video" }).entry;
    const quick = writeRoomEntry(store, group, { author: { kind: "person", id: personId, name: "Mina" }, text: "@Bolt make an avatar" }).entry;
    const row = (entryId: string) => store.messagesFor(group.threadId).find((message) => message.roomEntryId === entryId)!.id;
    const slot = "room-reply-r1";
    let beside = [{ id: bolt.id, since: 5_000, slot }];
    configureRoomDoor({
      store, hostName: () => "Casey", replying: () => beside,
      turnLine: (threadId) => threadId === slot ? { from: { botId: bolt.id }, turnLineId: row(quick.id) } : { from: { botId: atlas.id }, turnLineId: row(long.id), since: 3_000 },
    });
    store.patchGroup(group.id, { busyBotId: atlas.id });
    store.appendMessage(group.threadId, { role: "bot", kind: "activity", from: { botId: atlas.id, name: "Atlas", color: "blue" }, tool: { name: "Bash" } });
    store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "Drawing", from: { botId: bolt.id, name: "Bolt", color: "red" }, roomReplyId: "r1" });
    const working = async () => {
      const stream = await openStream(group.hosted.roomId, key, "0&with=bots,status", false, true);
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "status"));
      stream.close();
      return frames.flatMap((frame) => (frame.kind === "status" ? [frame.working] : []))[0];
    };
    expect(await working()).toEqual([
      { id: atlas.id, since: 3_000, asker: "host", askId: long.id, step: expect.any(String) },
      { id: bolt.id, since: 5_000, asker: `person:${personId}`, askId: quick.id },
    ]);
    beside = [];
    expect((await working())!.map((bot) => bot.id)).toEqual([atlas.id]);
    configureRoomDoor({ store, hostName: () => "Casey", turnLine: () => ({ from: { botId: atlas.id }, turnLineId: row(long.id), stopped: true }) });
    expect(await working()).toEqual([]);
  });

  it("keeps a teammate's bot's start over a lost stream, and begins its next work at zero", async () => {
    const group = crew([]);
    const { roomId } = group.hosted;
    const { key, personId } = await joined(group, "Mina");
    const pixel = addTeamBot(roomId, personId, "Pixel", "blue", []).id;
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const since = (ask?: string) => {
      setTeamBotsWorking(roomId, personId, ask === undefined ? [] : [pixel], () => ask || undefined);
      return teamBotsWorking(roomId)[0]?.since;
    };
    expect(since("e1")).toBe(1_000);
    now = 60_000;
    const stream = await openStream(roomId, key, 0);
    expect(teamBotsWorking(roomId)).toEqual([]);
    expect(since("e1")).toBe(1_000);
    expect(since("")).toBe(1_000);
    await shut(stream);
    expect(teamBotsWorking(roomId)).toEqual([]);
    expect(since("")).toBe(1_000);
    expect(since("e1")).toBe(1_000);
    expect(since("e2")).toBe(60_000);
    now = 90_000;
    expect(since()).toBeUndefined();
    expect(since("e2")).toBe(90_000);
  });

  it("passes on the message a teammate's bot works on, and takes a list that names none", async () => {
    const { addTeamBot } = await import("./team-bots.ts");
    const group = crew([]);
    const { roomId } = group.hosted;
    const { key, personId } = await joined(group, "Mina");
    const pixel = addTeamBot(roomId, personId, "Pixel", "blue", []).id;
    const told = async (body: object) => {
      expect((await post(`/room/v1/rooms/${roomId}/status`, body, { key })).status).toBe(200);
      return teamBotsWorking(roomId);
    };
    const since = expect.any(Number);
    expect(await told({ working: [pixel], asks: { [pixel]: "e1" } })).toEqual([{ id: pixel, since, askId: "e1" }]);
    expect(await told({ working: [pixel], asks: { [pixel]: "e 2\n" } })).toEqual([{ id: pixel, since }]);
    expect(await told({ working: [pixel] })).toEqual([{ id: pixel, since }]);
    expect(await told({ working: [], asks: "none" })).toEqual([]);
  });

  it.each(["half sent", "sent late"])("lets a status from before its PC's connection ended change nothing, %s", async (how) => {
    const { teamBotsHelping } = await import("./door-streams.ts");
    const group = crew([]);
    const { roomId } = group.hosted;
    const { key, personId } = await joined(group, "Mina");
    const pixel = addTeamBot(roomId, personId, "Pixel", "blue", []).id;
    const path = `/room/v1/rooms/${roomId}/status`;
    const old = await openStream(roomId, key, 0);
    const news = { working: [], helping: [pixel] };
    let late = () => post(path, { ...news, stream: old.id }, { key });
    if (how === "half sent") {
      const body = JSON.stringify(news);
      const answered = deferred<Reply>();
      const req = request({ host: "127.0.0.1", port: relayPort, method: "POST", path, headers: { host: HOST, origin: ORIGIN, authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": body.length, expect: "100-continue" }, agent: false },
        (res) => answered.resolve({ status: res.resume().statusCode ?? 0, headers: res.headers, body: null }));
      await new Promise((go) => { req.on("continue", go); req.flushHeaders(); });
      req.write(body.slice(0, 5));
      late = () => { req.end(body.slice(5)); return answered.promise; };
    }
    await shut(old);
    const now = await openStream(roomId, key, 0);
    expect((await late()).status).toBe(200);
    expect(teamBotsHelping(roomId)).toEqual([]);
    expect((await post(path, { ...news, stream: now.id }, { key })).status).toBe(200);
    expect(teamBotsHelping(roomId).map((bot) => bot.id)).toEqual([pixel]);
    now.close();
  });

  it("marks the unfinished parts of a teammate's answer in the host's thread", async () => {
    const group = crew([newBot("Wink").id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const botId = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const ask = hostSays(group, "@Pixel draft it");
    for (const [text, typed] of [["First part", ""], ["Last part", "@"]]) {
      const result = await post(`/room/v1/rooms/${roomId}/bot-send`, { botId, text, typed, replyToId: ask.id }, mina);
      expect(result.status).toBe(200);
    }
    expect(store.messagesFor(group.threadId).filter((row) => row.author?.id === botId).map((row) => row.replySource)).toEqual(["partial_answer", undefined]);
  });

  it.each(["check the map", "check the table"])("asks the host's bot once per task across a post, answer and correction: %s", async (task) => {
    const group = crew([newBot("Wink").id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const botId = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const ask = hostSays(group, "@Pixel draft it");
    const say = async (text: string, reply = true) => {
      const result = await post(`/room/v1/rooms/${roomId}/bot-send`, { botId, text, ...(reply ? { replyToId: ask.id } : { sourceId: ask.id }) }, mina);
      expect(result.status).toBe(200);
      return result.body.entry.id;
    };
    const draft = await say("Draft to follow. @Wink check the map", false);
    const starts = () => roomAsks(roomId, ["queued"]).map((row) => row.entryId);
    expect(starts()).toEqual([draft]);
    const answer = await say(`Ready. @Wink ${task}`);
    await say(`Corrected. @Wink ${task}`);
    expect(starts()).toEqual(task === "check the map" ? [draft] : [draft, answer]);
  });

  it("takes a new task in a long answer that began after the host bot started", async () => {
    const group = crew([newBot("Wink").id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const botId = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const ask = hostSays(group, "@Pixel draft it");
    const path = `/room/v1/rooms/${roomId}/bot-send`;
    await post(path, { botId, text: "@Wink check the map", sourceId: ask.id }, mina);
    expect(startAsk(roomAsks(roomId, ["queued"])[0]!.id)).toBe(true);
    await post(path, { botId, text: "@Wink check the table", replyToId: ask.id, typed: "" }, mina);
    const last = await post(path, { botId, text: "The end.", replyToId: ask.id, typed: "@Wink" }, mina);
    expect(roomAsks(roomId, ["queued"]).map((row) => row.entryId)).toEqual([last.body.entry.id]);
  });

  it("keeps a host bot's waiting post when its writer answers a different line", async () => {
    const group = crew([newBot("Wink").id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const botId = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const first = hostSays(group, "@Pixel draft it");
    const second = hostSays(group, first.text);
    setTeamBotsWorking(roomId, mina.personId, [botId], () => first.id);
    const path = `/room/v1/rooms/${roomId}/bot-send`;
    const draft = await post(path, { botId, text: "@Wink check it", sourceId: first.id }, mina);
    expect(roomAsks(roomId, ["queued"])).toEqual([]);
    const answer = await post(path, { botId, text: "@Wink check it", replyToId: second.id }, mina);
    expect(roomAsks(roomId, ["queued"]).map((row) => row.entryId)).toEqual([draft.body.entry.id, answer.body.entry.id]);
  });

  it.each(["idle between lines", "no working update"])("starts the host's bot once from a post and a two-line answer with %s", async (order) => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const botId = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const ask = hostSays(group, "@Pixel draft it");
    const stream = await openStream(roomId, mina.key, "0&with=bots", false, true);
    const send = async (path: string, body: object) => {
      const result = await post(`/room/v1/rooms/${roomId}/${path}`, body, mina);
      expect(result.status).toBe(200);
      return result.body.entry;
    };
    try {
      if (order === "idle between lines") await send("status", { working: [botId], asks: { [botId]: ask.id } });
      await send("bot-send", { botId, sourceId: ask.id, text: "Draft to follow. @Wink check it" });
      await send("bot-send", { botId, replyToId: ask.id, text: "@Wink " + "a".repeat(19_994), typed: "" });
      if (order === "idle between lines") await send("status", { working: [] });
      const before = roomAsks(roomId, ["queued"]).length;
      const last = await send("bot-send", { botId, replyToId: ask.id, text: "@Wink go on", typed: "@Wink" });
      expect([before, roomAsks(roomId, ["queued"]).map((ask) => ask.entryId)]).toEqual([0, [last.id]]);
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "entry" && frame.entry.id === last.id));
      let inTurn = false;
      const seen = [];
      for (const frame of frames) {
        if (frame.kind === "status") inTurn = Boolean(frame.turns?.includes(botId) || frame.working.some((bot) => bot.id === botId));
        if (frame.kind === "entry" && frame.entry.author.id === botId) seen.push(inTurn);
      }
      expect(seen).toEqual([true, true, true]);
    } finally {
      stream.close();
      await stream.closed;
    }
  });

  it.each(["Stop", "removal", "disconnect"])("ends the host's wait between parts of a teammate's answer on %s", async (end) => {
    const group = crew([newBot("Wink").id]);
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const botId = addTeamBot(roomId, mina.personId, "Pixel", "blue", []).id;
    const ask = hostSays(group, "@Pixel draft it");
    const stream = await openStream(roomId, mina.key, 0);
    const observer = await openStream(roomId, (await joined(group, "Ben")).key, 0, false, true);
    const say = (text: string, typed?: string) => post(`/room/v1/rooms/${roomId}/bot-send`, { botId, text, typed, ...(typed === undefined ? { sourceId: ask.id } : { replyToId: ask.id }) }, mina);
    try {
      const early = (await say("@Wink check it")).body.entry;
      await say("First part", "");
      expect(teamBotTurns(roomId).has(botId)).toBe(true);
      if (end === "Stop") stopBotChain(roomId);
      if (end === "removal") expect((await post(`/room/v1/rooms/${roomId}/bots/${botId}/remove`, {}, mina)).status).toBe(200);
      if (end === "disconnect") {
        stream.close();
        await observer.until((all) => all.some((frame) => frame.kind === "status" && !frame.online.includes(mina.personId)));
      }
      const starts = () => roomAsks(roomId, ["queued"]).map((row) => row.entryId);
      expect(teamBotTurns(roomId).has(botId)).toBe(false);
      expect(starts()).toEqual(end === "Stop" ? [] : [early.id]);
      if (end === "disconnect") {
        expect((await say("@Wink go on", "@Wink")).status).toBe(200);
        expect(starts()).toEqual([early.id]);
      }
    } finally {
      stream.close();
      observer.close();
      await Promise.all([stream.closed, observer.closed]);
    }
  });

  it("keeps a 200-line Korean bot snapshot under an older guest's 4 MiB reply limit", async () => {
    const wink = newBot("Wink");
    const group = crew([wink.id]);
    const { key } = await joined(group, "Mina");
    for (let i = 0; i < 200; i += 1) botSays(group, wink, `${i} ${"한".repeat(19_990)}`);
    const res = await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key });
    expect(res.status).toBe(200);
    expect(Buffer.byteLength(JSON.stringify(res.body))).toBeLessThan(4 * 1024 * 1024);
    expect(res.body.head).toBe(200);
    const seqs = res.body.entries.map((entry: { seq: number }) => entry.seq);
    expect(seqs.length).toBeGreaterThan(0);
    expect(seqs).toEqual(seqs.map((_: number, at: number) => 201 - seqs.length + at));
  });

  it("records each person's first join for the host, once, and tells the host on join and remove", async () => {
    const group = crew([newBot("Wink").id]);
    const changed: string[] = [];
    store.onChange((change) => {
      if (change.type === "group") changed.push(change.groupId);
    });
    const shared = roomCode(group.hosted.roomId);
    const join = { code: `wkr1:${HOST}:${shared.id}.${shared.secret}`, name: "Mina", device: "pc-mina-0123456789abcdef" };
    const first = await post("/room/v1/join", join);
    expect(first.status).toBe(200);
    expect(changed).toContain(group.id);
    expect((await post("/room/v1/join", join)).status).toBe(200);
    const view = { people: [{ name: "Mina" }], joins: [{ personId: first.body.person.id, name: "Mina", at: expect.any(Number) }] };
    expect(hostedRoomView(group.hosted)).toMatchObject(view);
    changed.length = 0;
    expect(removeRoomPerson(group.hosted.roomId, first.body.person.id)).toBe(true);
    expect(changed).toContain(group.id);
    expect(hostedRoomView(group.hosted)).toMatchObject({ people: [], joins: view.joins });
  });

  it("never gives a teammate a bot's name, so an @ reaches the bot", async () => {
    const group = crew([newBot("Wink").id]);
    const shared = roomCode(group.hosted.roomId);
    const res = await post("/room/v1/join", { code: `wkr1:${HOST}:${shared.id}.${shared.secret}`, name: "Wink", device: "pc-wink-0123456789abcdef" });
    expect(res.body.person.name).not.toBe("Wink");
  });
});

describe("the guest key", () => {
  it("opens no /api, internal or approval route, and not /api/health beyond its public answer", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    const routes: Array<[string, string, number]> = [
      ["GET", "/api/bots", 401],
      ["GET", `/api/threads/${group.threadId}/messages`, 401],
      ["POST", `/api/threads/${group.threadId}/requests/r1/answer`, 401],
      ["POST", "/api/approvals/a1", 401],
      ["GET", "/api/events", 401],
      ["GET", "/api/internal/agents", 404],
      ["POST", "/api/mailbox", 404],
      ["GET", "/api/phone/devices", 404],
    ];
    for (const [method, path, status] of routes) {
      const res = await call(path, { method, key, ...(method === "POST" ? { body: "{}" } : {}) });
      expect([path, res.status, res.headers["set-cookie"]]).toEqual([path, status, undefined]);
    }
    const health = await call("/api/health", { key });
    expect([health.status, health.body, health.headers["set-cookie"]]).toEqual([200, { ok: true }, undefined]);
    expect(await call("/api/health")).toMatchObject({ status: 200, body: { ok: true } });
    expect(reached).toEqual([]);
  });

  it("is never a phone cookie, never yields one, and a phone cookie never opens the door", async () => {
    const group = peopleRoom();
    const join = await post("/room/v1/join", { code: code(group, "Mina").code });
    expect(join.headers["set-cookie"]).toBeUndefined();
    const { key } = join.body;
    for (const cookie of [`__Host-wink_phone=${key}`, `wink_phone=${key}`]) {
      expect((await call("/api/bots", { headers: { cookie } })).status).toBe(401);
    }
    const snapshot = await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key });
    expect([snapshot.status, snapshot.headers["set-cookie"]]).toEqual([200, undefined]);
    const pairing = await post("/api/phone/pairing", {}, { local: true, headers: { authorization: `Bearer ${COMMS}` } });
    const token = new URL(pairing.body.url).hash.slice("#k=".length);
    const paired = await post("/api/phone/pair", { credential: token, name: "Pixel" });
    const phone = String(paired.headers["set-cookie"]).split(";")[0]!;
    expect((await call("/api/bots", { headers: { cookie: phone } })).status).toBe(200);
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { headers: { cookie: phone } })).status).toBe(401);
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "hi" }, { headers: { cookie: phone } })).status).toBe(401);
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
  });

  it("opens no linked-file grant", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    for (const path of [`/api/threads/${group.threadId}/linked-file`, `/api/threads/${group.threadId}/linked-file/${key}/x/clip.mp4`, `/api/threads/t1/linked-file/a/b/clip.mp4`]) {
      expect((await call(path, { key })).status).toBe(401);
    }
    expect(reached).toEqual([]);
  });

  it("is refused once missing, wrong, or past 20 bad tries from one peer", async () => {
    const group = peopleRoom();
    const path = `/room/v1/rooms/${group.hosted.roomId}/snapshot`;
    expect((await call(path)).body).toEqual({ error: "unauthorized" });
    expect((await call(path, { headers: { authorization: "Basic abc" } })).status).toBe(401);
    for (let i = 0; i < 19; i += 1) expect((await call(path, { key: `wkg_${"x".repeat(43)}` })).status).toBe(401);
    expect((await call(path, { key: "nope" })).status).toBe(401);
    expect((await call(path, { key: "nope" })).body).toEqual({ error: "rate-limited" });
    const { key } = await joined(group, "Mina");
    expect((await call(path, { key })).status).toBe(200);
  });

  it("caps unauthenticated door traffic at 120 a minute", async () => {
    const group = peopleRoom();
    const path = `/room/v1/rooms/${group.hosted.roomId}/snapshot`;
    for (let i = 0; i < 120; i += 1) expect((await call(path)).status).toBe(401);
    expect((await call(path)).status).toBe(429);
    expect((await post("/room/v1/join", { code: code(group, "Mina").code })).status).toBe(429);
    peer = "198.51.100.9";
    expect((await post("/room/v1/join", { code: code(group, "Jun").code })).status).toBe(200);
    peer = PEER;
    setTestTime(Date.now() + MINUTE);
    expect((await call(path)).status).toBe(401);
  });
});

describe("cross-room and foreign targets", () => {
  it("are 404 before any lookup or effect", async () => {
    const a = peopleRoom("A");
    const b = peopleRoom("B");
    const { key } = await joined(a, "Mina");
    await joined(b, "Joon");
    const other = hostSays(b, "B only");
    for (const action of ["snapshot", "stream?after=0"]) expect((await call(`/room/v1/rooms/${b.hosted.roomId}/${action}`, { key })).status).toBe(404);
    expect((await post(`/room/v1/rooms/${b.hosted.roomId}/send`, { text: "into B" }, { key })).status).toBe(404);
    expect((await post(`/room/v1/rooms/${b.hosted.roomId}/leave`, {}, { key })).status).toBe(404);
    expect((await post(`/room/v1/rooms/unknown-room/send`, { text: "x" }, { key })).status).toBe(404);
    expect((await post(`/room/v1/rooms/${a.hosted.roomId}/send`, { text: "reply", replyToId: other.id }, { key })).body).toEqual({ error: "no such message in this room" });
    expect((await post(`/room/v1/rooms/${a.hosted.roomId}/send`, { text: "reply", replyToId: "../x" }, { key })).status).toBe(404);
    expect((await post(`/room/v1/rooms/${a.hosted.roomId}/asks/${other.id}/cancel`, {}, { key })).body).toEqual({ error: "no such ask" });
    expect(recentRoomEntries(a.hosted.roomId, 5)).toEqual([]);
    expect(recentRoomEntries(b.hosted.roomId, 5).map((entry) => entry.text)).toEqual(["B only"]);
    expect(roomPeople(b.hosted.roomId).map((person) => person.name)).toEqual(["Joon"]);
    expect(store.messagesFor(a.threadId)).toEqual([]);
  });
});

describe("join", () => {
  it("swaps a live code for a key once, and refuses a replay", async () => {
    const group = peopleRoom();
    const invite = code(group, "Mina");
    const res = await post("/room/v1/join", { code: invite.code });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ roomId: group.hosted.roomId, person: { id: expect.any(String), name: "Mina" }, key: expect.stringMatching(/^wkg_[A-Za-z0-9_-]{43}$/) });
    expect(await post("/room/v1/join", { code: invite.code })).toMatchObject({ status: 404, body: { error: "no-invite" } });
    expect(roomPeople(group.hosted.roomId).map((person) => person.name)).toEqual(["Mina"]);
  });

  it("refuses an expired code", async () => {
    const group = peopleRoom();
    const invite = code(group, "Mina");
    setTestTime(Date.now() + 7 * 24 * 60 * MINUTE);
    expect(await post("/room/v1/join", { code: invite.code })).toMatchObject({ status: 404, body: { error: "no-invite" } });
    expect(roomPeople(group.hosted.roomId)).toEqual([]);
  });

  it("kills a code after 5 wrong secrets", async () => {
    const group = peopleRoom();
    const invite = code(group, "Mina");
    const wrong = `wkr1:${HOST}:${invite.inviteId}.wki_${"A".repeat(43)}`;
    for (let i = 0; i < 4; i += 1) expect(await post("/room/v1/join", { code: wrong })).toMatchObject({ status: 401, body: { error: "wrong-secret" } });
    expect(await post("/room/v1/join", { code: wrong })).toMatchObject({ status: 401, body: { error: "too-many-tries" } });
    expect(await post("/room/v1/join", { code: invite.code })).toMatchObject({ status: 404, body: { error: "no-invite" } });
    expect(roomPeople(group.hosted.roomId)).toEqual([]);
  });

  it("takes only this relay's code, under 1 KB", async () => {
    const group = peopleRoom();
    const invite = code(group, "Mina");
    for (const bad of [invite.code.replace(HOST, "other1234567890a.wink.test"), invite.code.toUpperCase(), ` ${invite.code}`, invite.code.replace("wkr1", "wkr2"), `${invite.inviteId}.${invite.secret}`, 42]) {
      expect(await post("/room/v1/join", { code: bad })).toMatchObject({ status: 400, body: { error: "bad-code" } });
    }
    expect((await call("/room/v1/join", { method: "POST", body: "not json" })).status).toBe(400);
    expect(await post("/room/v1/join", { code: invite.code, pad: "x".repeat(1024) })).toMatchObject({ status: 413, body: { error: "too large" } });
    expect((await post("/room/v1/join", { code: invite.code })).status).toBe(200);
  });

  it("is rate limited at 20 a minute", async () => {
    const group = peopleRoom();
    for (let i = 0; i < 20; i += 1) expect((await post("/room/v1/join", { code: `wkr1:${HOST}:nope${i}.wki_${"A".repeat(43)}` })).status).toBe(404);
    const invite = code(group, "Mina");
    expect(await post("/room/v1/join", { code: invite.code })).toMatchObject({ status: 429, body: { error: "busy" } });
    peer = "2001:db8:1:2::9";
    expect((await post("/room/v1/join", { code: code(group, "Jun").code })).status).toBe(200);
    peer = PEER;
    setTestTime(Date.now() + MINUTE);
    expect((await post("/room/v1/join", { code: invite.code })).status).toBe(200);
  });
});

describe("snapshot and stream", () => {
  it("serves 1.0.357 as before and opens selected lines only in this room, under the same rules", async () => {
    const group = peopleRoom("A");
    const { roomId } = group.hosted;
    const { key } = await joined(group, "Mina");
    const other = hostSays(peopleRoom("B"), "not in A");
    const author = { kind: "person" as const, id: "visitor-kim", name: "Kim (guest)" };
    const line = appendRoomEntry(roomId, { author, text: "hi", typed: "" });
    hostSays(group, "welcome");
    const headers = { "x-orbit-room-files": "1", "x-orbit-room-media": "1", "x-orbit-room-many-files": "1", "x-orbit-room-visitors": "1" };
    const snapshot = `/room/v1/rooms/${roomId}/snapshot?with=bots`;
    const old = await call(snapshot, { key, headers });
    expect(old.body).toMatchObject({ head: 2, entries: [{ author, text: "hi" }, { text: "welcome" }] });
    const stream = await openStream(roomId, key, 0, false, false, headers);
    try {
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "entry" && frame.entry.seq === 2));
      expect(frames.flatMap((frame) => frame.kind === "entry" ? [frame.entry.text] : [])).toEqual(["hi", "welcome"]);
    } finally {
      stream.close();
    }
    const selected = `${snapshot}&ids=${line.id},${other.id},absent`;
    expect((await call(selected, { key, headers })).body).toEqual({ entries: [{ ...line, author, text: "hi" }] });
    expect((await call(selected, { key })).body).toEqual({ entries: [{ ...line, text: "A guest wrote here. Update Wink to read it.", standIn: true }] });
    expect((await call(selected, { headers })).status).toBe(401);
    expect((await call(`${snapshot}&ids=bad/id`, { key })).status).toBe(400);
    expect((await call(`${snapshot}&ids=${Array(11).fill(line.id).join(",")}`, { key })).status).toBe(400);
  });

  it.each([false, true])("keeps a 51-file post and its follow-up readable in history, missed requests and live delivery (many files: %s)", async (many) => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const { key, personId } = await joined(group, "Mina");
    addTeamBot(roomId, personId, "Fern", "blue", []);
    const headers = { "x-orbit-room-files": "1", "x-orbit-room-media": "1", ...(many && { "x-orbit-room-many-files": "1" }) };
    const files = Array.from({ length: 51 }, (_, i) => ({ id: String(i).padStart(24, "a"), name: `${i}.txt`, type: "text/plain", bytes: 1, sha256: "0".repeat(64) }));
    const draft = { author: { kind: "host", id: "host", name: "Hana" } as const, text: "@Fern review", files };
    const expected = many ? files : files.slice(0, 50);
    appendRoomEntry(roomId, draft);
    hostSays(group, "Meet Tuesday");
    const path = `/room/v1/rooms/${roomId}`;
    for (const page of ["snapshot", "snapshot?before=3"]) {
      const { body } = await call(`${path}/${page}`, { key, headers });
      expect(body.entries).toMatchObject([{ text: draft.text, files: expected }, { text: "Meet Tuesday" }]);
    }
    const missed = await call(path + "/missed?after=0&through=2", { key, headers });
    expect(missed.body.requests[0].entry.files).toEqual(expected);
    const stream = await openStream(roomId, key, 0, false, false, headers);
    try {
      await stream.until(frames => frames.some(frame => frame.kind === "entry" && frame.entry.seq === 2));
      writeRoomEntry(store, group, draft);
      const frames = await stream.until(all => all.some(frame => frame.kind === "entry" && frame.entry.seq === 3));
      expect(frames.flatMap(frame => frame.kind === "entry" ? [frame.entry.files] : [])).toEqual([expected, undefined, expected]);
    } finally {
      stream.close();
    }
  });

  it("snapshot: head, the last 200 entries and full state, 30 a minute", async () => {
    configureRoomDoor({ store, hostName: () => "Hana" });
    const group = peopleRoom();
    store.patchGroup(group.id, { bulletin: "Be kind" });
    const { key, personId } = await joined(group, "Mina");
    for (let i = 1; i <= 205; i += 1) hostSays(group, `line ${i}`);
    const res = await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key });
    expect(res.status).toBe(200);
    expect(res.body.head).toBe(205);
    expect(res.body.entries).toHaveLength(200);
    expect(res.body.entries[0]).toEqual({ seq: 6, id: expect.any(String), at: expect.any(Number), author: { kind: "host", id: "host", name: "Edward" }, text: "line 6" });
    expect(res.body.state).toEqual({
      version: expect.any(Number), roomName: "Team", instructions: "Be kind", answers: { kind: "everyone" }, host: "Hana",
      me: { id: personId, name: "Mina" }, people: [{ id: personId, name: "Mina", works: false }], bots: [], teamBots: [], workers: [], myAsks: [],
    });
    for (let i = 1; i < 30; i += 1) expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key })).status).toBe(200);
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key })).body).toEqual({ error: "rate-limited" });
  });

  it("stream: state, replay after seq, then live; an entry written after the snapshot arrives once", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    hostSays(group, "one");
    const snap = await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key });
    const late = await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "two" }, { key });
    expect(late.status).toBe(200);
    const stream = await openStream(group.hosted.roomId, key, snap.body.head);
    expect(stream.status).toBe(200);
    await stream.until((frames) => frames.length >= 3);
    writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Edward" }, text: "three" });
    const frames = await stream.until((all) => all.length >= 4);
    expect(kinds(frames)).toEqual(["state", "steps", "entry:two", "entry:three"]);
    expect(frames.flatMap((frame) => (frame.kind === "entry" ? [frame.entry.seq] : []))).toEqual([2, 3]);
    stream.close();
  });

  it("stream: reset when after is past head or over 1,000 behind, then live", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    hostSays(group, "one");
    const ahead = await openStream(group.hosted.roomId, key, 5);
    expect(kinds(await ahead.until((frames) => frames.length >= 3))).toEqual(["state", "steps", "reset"]);
    await shut(ahead);
    for (let i = 0; i < 1_001; i += 1) hostSays(group, `x${i}`);
    const behind = await openStream(group.hosted.roomId, key, 0);
    expect(kinds(await behind.until((frames) => frames.length >= 3))).toEqual(["state", "steps", "reset"]);
    await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "live" }, { key });
    expect(kinds(await behind.until((frames) => frames.length >= 4))).toEqual(["state", "steps", "reset", "entry:live"]);
    await shut(behind);
    const edge = await openStream(group.hosted.roomId, key, 3);
    expect(edge.status).toBe(200);
    const frames = await edge.until((all) => all.length >= 1002);
    expect(frames.filter((frame) => frame.kind === "entry")).toHaveLength(1000);
    expect(kinds(frames).includes("reset")).toBe(false);
    edge.close();
  });

  it("stream: tells the last Stop before the missed lines, and how far it reaches", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const { key } = await joined(group, "Mina");
    hostSays(group, "one");
    stopBotChain(roomId);
    closeRoomsDb();
    const first = await openStream(roomId, key, 0);
    expect((await first.until((frames) => frames.length >= 4)).slice(2)).toMatchObject([{ kind: "stopped", seq: 1 }, { kind: "entry", entry: { seq: 1 } }]);
    await shut(first);
    hostSays(group, "two");
    const second = await openStream(roomId, key, 1);
    expect((await second.until((frames) => frames.length >= 4)).slice(2)).toMatchObject([{ kind: "stopped", seq: 1, until: 2 }, { kind: "entry", entry: { seq: 2 } }]);
    stopBotChain(roomId);
    expect((await second.until((frames) => frames.length >= 5)).at(-1)).toEqual({ kind: "stop", seq: 2 });
    await shut(second);
  });

  it("keeps a new request for a teammate through a clock jump", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    addTeamBot(roomId, mina.personId, "Mochi", "blue", []);
    hostSays(group, "@Mochi open");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86_400_000);
    try {
      const reply = await call(`/room/v1/rooms/${roomId}/missed?after=0&through=9999`, { key: mina.key });
      expect(reply.body).toMatchObject({ requests: [{ entry: { text: "@Mochi open" } }] });
    } finally {
      clock.mockRestore();
    }
  });

  it("missed: only the requests to the person's own bots that nobody answered, ended or stopped, a page at a time", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const bea = await joined(group, "Bea");
    const mochi = addTeamBot(roomId, mina.personId, "Mochi", "blue", []);
    const other = addTeamBot(roomId, bea.personId, "Rook", "blue", []);
    const says = (bot: typeof mochi, text: string, extra: object = {}) => appendRoomEntry(roomId, { author: { kind: "bot", id: bot.id, name: bot.name, owner: bot.owner }, text, ...extra });
    const get = async (after = 0, through = 9_999) => (await call(`/room/v1/rooms/${roomId}/missed?after=${after}&through=${through}`, { key: mina.key })).body as { requests: Array<{ entry: { text: string }; bots: string[]; lines: Array<{ text: string }> }>; through: number };
    appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Mochi yesterday" }, Date.now() - 25 * 60 * MINUTE);
    hostSays(group, "the price is 40");
    hostSays(group, "@Mochi open");
    hostSays(group, "@Rook not hers");
    says(mochi, "Done.", { replyToId: hostSays(group, "@Mochi answered").id });
    says(mochi, "Mochi stopped.", { replyToId: hostSays(group, "@Mochi ended").id, askEnd: "cancelled" });
    const relay = hostSays(group, "@Rook ask Mochi");
    says(other, "@Mochi stopped", { replyToId: relay.id });
    stopBotChain(roomId);
    hostSays(group, "lunch?");
    says(other, "@Mochi late", { replyToId: relay.id });
    says(other, "@Mochi fresh", { replyToId: hostSays(group, "@Rook ask again").id });
    const all = await get();
    expect(all.requests.map((request) => [request.entry.text, request.bots])).toEqual([["@Mochi fresh", [mochi.id]]]);
    expect(all.requests[0]!.lines.at(-1)?.text).toBe("@Rook ask again");
    expect(all.through).toBe(9_999);
    for (let i = 0; i < 1_100; i += 1) hostSays(group, `mail me at x${i}@example.test`);
    hostSays(group, "@Mochi last");
    const page = await get(14);
    expect(page).toEqual({ requests: [], through: 1_014 });
    expect((await get(page.through)).requests.map((request) => request.entry.text)).toEqual(["@Mochi last"]);
    expect((await call(`/room/v1/rooms/${roomId}/missed?after=x&through=1`, { key: mina.key })).status).toBe(400);
  });

  it("missed: a bot's later tag on a request the bot answered before, also after 60 quick turns", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const mochi = addTeamBot(roomId, mina.personId, "Mochi", "blue", []);
    const rook = addTeamBot(roomId, (await joined(group, "Bea")).personId, "Rook", "blue", []);
    const says = (bot: typeof mochi, text: string, replyToId: string) => appendRoomEntry(roomId, { author: { kind: "bot", id: bot.id, name: bot.name, owner: bot.owner }, text, replyToId });
    const get = async () => ((await call(`/room/v1/rooms/${roomId}/missed?after=0&through=9999`, { key: mina.key })).body as { requests: Array<{ entry: { text: string } }> }).requests.map((request) => request.entry.text);
    const first = says(rook, "@Mochi round one", hostSays(group, "@Rook work with Mochi").id);
    const second = says(rook, "@Mochi round two", first.id);
    const answer = says(mochi, "One is done.", first.id);
    expect(await get()).toEqual(["@Mochi round two"]);
    says(mochi, "Two is done.", second.id);
    expect(await get()).toEqual([]);
    for (let turn = 0; turn < 60; turn += 1) says(turn % 2 ? mochi : rook, "go on", answer.id);
    says(rook, "@Mochi one more", answer.id);
    expect(await get()).toEqual(["@Mochi one more"]);
    says(rook, "@Mochi after a word", hostSays(group, "@Rook go on").id);
    expect(await get()).toEqual(["@Mochi one more", "@Mochi after a word"]);
  });

  it("missed: keeps a post when the same bot answers a different line", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    addTeamBot(roomId, mina.personId, "Mochi", "blue", []);
    const rook = addTeamBot(roomId, (await joined(group, "Bea")).personId, "Rook", "blue", []);
    const author = { kind: "bot" as const, id: rook.id, name: rook.name, owner: rook.owner };
    const first = hostSays(group, "@Rook draft it");
    const second = hostSays(group, first.text);
    const draft = appendRoomEntry(roomId, { author, text: "@Mochi check it", turnRootId: first.id });
    const answer = appendRoomEntry(roomId, { author, text: draft.text, replyToId: second.id });
    const missed = await call(`/room/v1/rooms/${roomId}/missed?after=0&through=9999`, { key: mina.key });
    expect(missed.body.requests.map(({ entry }: { entry: { id: string } }) => entry.id)).toEqual([draft.id, answer.id]);
  });

  it("missed: a tag a bot posted while it worked and had again in its answer once, but both of two turns", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const mochi = addTeamBot(roomId, mina.personId, "Mochi", "blue", []);
    const rook = addTeamBot(roomId, (await joined(group, "Bea")).personId, "Rook", "blue", []);
    const says = (text: string, replyToId?: string) => appendRoomEntry(roomId, { author: { kind: "bot", id: rook.id, name: rook.name, owner: rook.owner }, text, replyToId });
    const get = async () => ((await call(`/room/v1/rooms/${roomId}/missed?after=0&through=9999`, { key: mina.key })).body as { requests: Array<{ entry: { text: string }; bots: string[] }> }).requests.map((request) => [request.entry.text, request.bots]);
    const first = hostSays(group, "@Rook draft it");
    says("Draft to follow. @Mochi check it");
    says("The draft is ready. @Mochi check it", first.id);
    says("@Mochi the news of today");
    says("@Mochi check the title", hostSays(group, "@Rook the title").id);
    expect(await get()).toEqual([["The draft is ready. @Mochi check it", [mochi.id]], ["@Mochi the news of today", [mochi.id]], ["@Mochi check the title", [mochi.id]]]);
    // the host's own bot
    const own = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Kit draft it" });
    const kit = (text: string, extra: object) => appendRoomEntry(roomId, { author: { kind: "bot", id: "kit", name: "Kit" }, text, turnRootId: own.id, ...extra });
    kit("Kit's draft follows. @Mochi check it", {});
    kit("Kit's draft is ready. @Mochi check it", { requestIds: [own.id] });
    expect((await get()).slice(3)).toEqual([["Kit's draft is ready. @Mochi check it", [mochi.id]]]);
  });

  it.each(["the host's PC", "the owner's other PC"])("a member's bot taken out from %s: every request it still had ends with one line", async (where) => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const mochi = addTeamBot(roomId, mina.personId, "Mochi", "blue", []);
    const rook = addTeamBot(roomId, (await joined(group, "Bea")).personId, "Rook", "blue", []);
    const says = (bot: typeof mochi, text: string, replyToId: string) => appendRoomEntry(roomId, { author: { kind: "bot", id: bot.id, name: bot.name, owner: bot.owner }, text, replyToId });
    says(mochi, "Done.", hostSays(group, "@Mochi answered").id);
    const running = hostSays(group, "@Mochi runs now");
    says(mochi, "One moment.", running.id);
    const relay = hostSays(group, "@Rook ask Mochi, not @Rookery");
    const passed = says(rook, "@Mochi check it", relay.id);
    const own = hostedSend(group, { kind: "person", id: mina.personId }, "@Mochi mine too").entry;
    const working = where === "the host's PC" ? [running.id] : [];
    setTeamBotsWorking(roomId, mina.personId, working.length ? [mochi.id] : [], () => running.id);
    const ends = () => roomBotEntries(roomId, mochi.id, 0).filter((line) => line.askEnd).map((line) => [line.text, line.replyToId, line.author.owner]);
    const end = (id: string) => ["Mochi couldn't finish this.", id, mina.personId];
    if (where === "the host's PC") expect(removeRoomTeamBot(roomId, mochi.id)).toBe(true);
    else {
      const device = "pc-owner-0123456789abcdef";
      const { id, secret } = ownerRoomCode(roomId, device);
      const seat = joinRoom(id, secret, [], { name: "Edward", device });
      if (!seat.ok) throw new Error(seat.error);
      expect((await post(`/room/v1/rooms/${roomId}/bots/${mochi.id}/remove`, {}, { key: seat.key })).status).toBe(200);
    }
    expect(ends()).toEqual([...working, passed.id, own.id].map(end));
    expect(removeRoomTeamBot(roomId, rook.id)).toBe(true);
    expect(roomBotEntries(roomId, rook.id, 0).filter((line) => line.askEnd)).toEqual([]);
  });

  it("stream: after is required, 2 open per person, 10 connects a minute", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    for (const after of ["", "-1", "x", "1e3"]) expect((await call(`/room/v1/rooms/${group.hosted.roomId}/stream?after=${after}`, { key })).body).toEqual({ error: "bad after" });
    const first = await openStream(group.hosted.roomId, key, 0);
    const second = await openStream(group.hosted.roomId, key, 0);
    await Promise.all([first.until((f) => f.length > 0), second.until((f) => f.length > 0)]);
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/stream?after=0`, { key })).body).toEqual({ error: "too many streams" });
    for (const open of [first, second]) await shut(open);
    for (let i = 0; i < 7; i += 1) {
      const next = await openStream(group.hosted.roomId, key, 0);
      expect(next.status).toBe(200);
      await shut(next);
    }
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/stream?after=0`, { key })).body).toEqual({ error: "rate-limited" });
  });

  it("keeps a host bot's sync id and the right to post as it off a teammate's seat", async () => {
    const bot = store.createBot();
    const roomId = createRoom("Team").id;
    const group = { ...store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId }), hosted: { roomId } };
    const syncId = "private-sync-id";
    configureRoomDoor({ store, hostName: () => "Edward", botSyncId: () => syncId });
    const guest = await joined(group, "Mina");
    const path = `/room/v1/rooms/${roomId}`;
    const snapshot = await call(path + "/snapshot", guest);
    expect(snapshot.body.state.bots).toMatchObject([{ id: bot.id }]);
    expect(JSON.stringify(snapshot.body)).not.toContain(syncId);
    const stream = await openStream(roomId, guest.key, 0);
    await stream.until((frames) => frames.length >= 2);
    store.patchGroup(group.id, { name: "Updated" });
    const frames = await stream.until((rows) => rows.length >= 3);
    expect(JSON.stringify(frames)).not.toContain(syncId);
    expect(await post(path + "/bot-send", { botId: bot.id, syncId, text: "Hi" }, guest)).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect(recentRoomEntries(roomId, 1)).toEqual([]);
    stream.close();
  });

  it("rejects a delayed post from a stopped request after somebody writes again", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const guest = await joined(group, "Lake");
    const bot = addTeamBot(roomId, guest.personId, "Pine", "blue", []);
    const first = hostSays(group, "@Pine start");
    stopBotChain(roomId);
    const next = hostSays(group, "@Pine now");
    const path = `/room/v1/rooms/${roomId}/bot-send`;
    expect((await post(path, { botId: bot.id, text: "late", sourceId: first.id }, guest)).status).toBe(409);
    expect((await post(path, { botId: bot.id, text: "fresh", sourceId: next.id }, guest)).status).toBe(200);
    expect(recentRoomEntries(roomId, 3).map(entry => entry.text)).toEqual(["@Pine start", "@Pine now", "fresh"]);
  });

  it("leaves the other PC's answer for Retry when Stop cancels the tap ahead of it", async () => {
    const bot = store.createBot();
    const roomId = createRoom("Team").id;
    const group = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId }) as HostedGroup;
    const device = "pc-owner-0123456789abcdef";
    const { id, secret } = ownerRoomCode(roomId, device);
    const owner = joinRoom(id, secret, [], { name: "River", device });
    if (!owner.ok) throw new Error(owner.error);
    const card = store.appendMessage(group.threadId, {
      role: "bot", kind: "options", from: { botId: bot.id, name: bot.name, color: "blue" },
      card: { title: "Q", subtitle: "Go ahead?", options: ["Yes", "No"], askUser: true, staysOpen: true },
    });
    store.patchGroup(group.id, { busyBotId: bot.id });
    let read = (_: boolean) => {};
    const steer = vi.fn(() => new Promise<boolean>(resolve => { read = resolve; }));
    const routes = createGroupRoutes({
      store, groupIsWorking: () => true, userName: () => "River", sendSequencer: new SendSequencer(),
      instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer, interruptTurn: async () => {} } }),
      resolveReplyTarget: vi.fn(), cancelGroupTurnOperations: vi.fn(), taskResumes: { forgetThread: vi.fn() },
      bumpTurnEpoch: () => 1, markThreadInterrupted: vi.fn(), flushInterruptedTask: vi.fn(), closeOpenApprovals: vi.fn(),
      releaseInterruptedBot: vi.fn(), publicGroupState: (g: object) => g, broadcast: vi.fn(),
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const waiting = vi.fn();
    configureRoomDoor({ store, hostName: () => "River", stopGroup: routes.stopGroup, answerLine: (...args) => {
      const sent = routes.answerLine(...args);
      waiting();
      return sent;
    } });
    const path = `/room/v1/rooms/${roomId}`;
    const auth = { key: owner.key };
    const tap = routes.settleQuestion(group, card.id, { choice: "Yes" });
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    const body = { text: "Wait for tomorrow", questionId: card.id, sendId: "other-pc-answer-1" };
    const typed = post(path + "/send", body, auth);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
    expect(recentRoomEntries(roomId, 1)).toEqual([]);
    expect((await post(path + "/stop", { seq: 0 }, auth)).status).toBe(200);
    read(false);
    expect(await tap).toMatchObject({ body: { cancelled: true } });
    expect((await typed).status).toBe(409);
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(recentRoomEntries(roomId, 1)).toEqual([]);
    expect((await post(path + "/send", body, auth)).status).toBe(200);
    expect(deps.dispatch).toHaveBeenCalledOnce();
    expect(store.messagesFor(group.threadId).filter(row => row.role === "user")).toMatchObject([{ text: body.text, answersCard: card.id }]);
  });

  it("reports a guest's failed Stop save and leaves only the host's request after restart", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const ben = await joined(group, "Ben"), cam = await joined(group, "Cam");
    addTeamBot(roomId, cam.personId, "Cedar", "blue", []);
    const path = `/room/v1/rooms/${roomId}`;
    hostSays(group, "@Cedar host");
    await post(`${path}/send`, { text: "@Cedar guest" }, ben);
    const { seq } = recentRoomEntries(roomId, 1)[0]!;
    stopRoom(roomId, 0, ben.personId);
    roomsDatabase().exec("CREATE TEMP TRIGGER full BEFORE INSERT ON room_person_stops BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect.soft(await post(`${path}/stop`, { seq, mine: true }, ben)).toMatchObject({ status: 500, body: { code: "INTERNAL_ERROR" } });
    closeRoomsDb();
    expect((await call(`${path}/missed?after=0&through=999`, cam)).body.requests.map((row: { entry: { text: string } }) => row.entry.text)).toEqual(["@Cedar host"]);
  });

  it("keeps another person's missed orders and lets each person stop only their own", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const ben = await joined(group, "Ben");
    const cam = await joined(group, "Cam");
    const bot = addTeamBot(roomId, cam.personId, "Cedar", "blue", []);
    const path = `/room/v1/rooms/${roomId}`;
    const missed = async () => ((await call(`${path}/missed?after=0&through=999`, cam)).body as { requests: Array<{ entry: { text: string } }> }).requests.map(row => row.entry.text);
    hostSays(group, "@Cedar host");
    await post(`${path}/send`, { text: "@Cedar first" }, ben);
    stopBotChain(roomId);
    closeRoomsDb();
    expect(await missed()).toEqual(["@Cedar first"]);
    const first = recentRoomEntries(roomId, 1)[0]!;
    const fresh = hostSays(group, "@Cedar new");
    expect((await post(`${path}/stop`, { seq: fresh.seq, mine: true }, ben)).status).toBe(200);
    closeRoomsDb();
    expect(await missed()).toEqual(["@Cedar new"]);
    expect((await post(`${path}/bot-send`, { botId: bot.id, text: "late", sourceId: first.id }, cam)).status).toBe(409);
    expect((await post(`${path}/bot-send`, { botId: bot.id, text: "ok", sourceId: fresh.id }, cam)).status).toBe(200);
  });

  it("names who stopped a teammate's bot only as its owner, or as somebody whose Stop the room knows", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const ben = await joined(group, "Ben");
    const cam = await joined(group, "Cam");
    const bot = addTeamBot(roomId, cam.personId, "Cedar", "blue", []);
    const path = `/room/v1/rooms/${roomId}`;
    await post(`${path}/send`, { text: "@Cedar first" }, ben);
    const asked = recentRoomEntries(roomId, 1)[0]!;
    const ended = async (askWhy: string) => (await post(`${path}/bot-send`, { botId: bot.id, text: "Cancelled.", replyToId: asked.id, askEnd: "cancelled", askWhy }, cam)).body.entry.askWhy;
    expect(await ended(`person:${ben.personId}`)).toBeUndefined();
    expect(await ended(`person:${cam.personId}`)).toBe(`person:${cam.personId}`);
    expect((await post(`${path}/stop`, { seq: asked.seq, mine: true }, ben)).status).toBe(200);
    expect(await ended(`person:${ben.personId}`)).toBe(`person:${ben.personId}`);
    expect(await ended("host")).toBeUndefined();
  });

  it("forwards Stop only from the owner's other PC", async () => {
    const stopGroup = vi.fn(async () => {});
    configureRoomDoor({ store, hostName: () => "River", stopGroup });
    const group = peopleRoom();
    const roomId = group.hosted.roomId;
    const guest = await joined(group, "Lake");
    const device = "pc-owner-0123456789abcdef";
    const { id, secret } = ownerRoomCode(roomId, device);
    const owner = joinRoom(id, secret, [], { name: "River", device });
    if (!owner.ok) throw new Error(owner.error);
    const path = `/room/v1/rooms/${roomId}/stop`;
    expect((await post(path, { seq: 0 }, guest)).status).toBe(403);
    expect(stopGroup).not.toHaveBeenCalled();
    expect((await post(path, { seq: 0 }, { key: owner.key })).status).toBe(200);
    expect(stopGroup).toHaveBeenCalledOnce();
    await post(`/room/v1/rooms/${roomId}/send`, { text: "next" }, guest);
    expect((await post(path, { seq: 0 }, { key: owner.key })).status).toBe(409);
    expect(stopGroup).toHaveBeenCalledOnce();
    const { seq } = recentRoomEntries(roomId, 1)[0]!;
    appendRoomEntry(roomId, { author: { kind: "bot", id: "a", name: "Alpha" }, text: "@Beta go" });
    const last = appendRoomEntry(roomId, { author: { kind: "bot", id: "b", name: "Beta" }, text: "@Cedar finish" });
    expect(await post(path, { seq }, { key: owner.key })).toMatchObject({ status: 200, body: { ok: true, seq: last.seq } });
    hostSays(group, "another request");
    expect((await post(path, { seq }, { key: owner.key })).status).toBe(409);
    expect(stopGroup).toHaveBeenCalledTimes(2);
  });

  it("lets the owner's other PC remove the host's bot for every seat", async () => {
    const edits = groupEdits({ store, checkedMemberIds: vi.fn() }, vi.fn());
    configureRoomDoor({ store, hostName: () => "Edward", removeMember: edits.removeMember });
    const bot = store.createBot();
    const roomId = createRoom("Team").id;
    const group = { ...store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId }), hosted: { roomId } };
    const guest = await joined(group, "Mina");
    const device = "pc-owner-0123456789abcdef";
    const { id, secret } = ownerRoomCode(roomId, device);
    const owner = joinRoom(id, secret, [], { name: "Edward", device });
    if (!owner.ok) throw new Error(owner.error);
    const path = `/room/v1/rooms/${roomId}/bots/${bot.id}/remove`;
    const streams = await Promise.all([guest.key, owner.key].map((key) => openStream(roomId, key, 0)));
    for (const stream of streams) await stream.until((frames) => frames.length >= 2);
    expect((await post(path, {}, guest)).status).toBe(404);
    expect(store.group(group.id)?.memberIds).toEqual([bot.id]);
    expect(await post(path, {}, { key: owner.key })).toMatchObject({ status: 200, body: { ok: true } });
    expect(store.group(group.id)?.memberIds).toEqual([]);
    expect(peopleOnlyRoom(roomId)).toBe(true);
    expect(store.bot(bot.id)).toBeDefined();
    for (const stream of streams) {
      const frames = await stream.until((rows) => rows.some((frame) => frame.kind === "state" && !frame.state.bots.length));
      expect(frames[0]).toMatchObject({ kind: "state", state: { bots: [{ id: bot.id }], hostSeats: [owner.person.id] } });
      stream.close();
    }
  });

  it("a room change reaches open streams as full state with a higher version, with no message", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, mina.key, 0);
    const [first] = await stream.until((frames) => frames.length >= 2);
    store.patchGroup(group.id, { unread: true });
    store.patchGroup(group.id, { pinned: true });
    store.patchGroup(group.id, { name: "Lunch crew", bulletin: "Fridays" });
    const renamed = await stream.until((frames) => frames.length >= 3);
    const joon = await joined(group, "Joon");
    const after = await stream.until((frames) => frames.length >= 4);
    expect(kinds(after)).toEqual(["state", "steps", "state", "state"]);
    const versions = after.filter((frame) => frame.kind === "state").map((frame) => frame.state.version);
    expect(versions[1]).toBeGreaterThan(versions[0]!);
    expect(versions[2]).toBeGreaterThan(versions[1]!);
    expect(renamed[2]).toMatchObject({ kind: "state", state: { roomName: "Lunch crew", instructions: "Fridays" } });
    expect(JSON.stringify(after)).not.toContain("pinned");
    expect(after[3]).toMatchObject({ kind: "state", state: { me: { id: mina.personId }, people: [{ id: mina.personId, name: "Mina" }, { id: joon.personId, name: "Joon" }] } });
    expect(first).toMatchObject({ kind: "state" });
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
    stream.close();
  });

  it("room delete sends ended", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, key, 0);
    await stream.until((frames) => frames.length >= 2);
    store.deleteGroup(group.id);
    expect(kinds(await stream.until((frames) => frames.at(-1)?.kind === "ended"))).toEqual(["state", "steps", "ended"]);
    await stream.closed;
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key })).status).toBe(404);
  });
});

describe("stream internals", () => {
  class FakeRes extends EventEmitter {
    written: string[] = [];
    writableLength = 0;
    writableEnded = false;
    destroyed = false;
    socket = null;
    write(chunk: string) {
      this.written.push(chunk);
      return true;
    }
    end() {
      this.writableEnded = true;
    }
    destroy() {
      this.destroyed = true;
      this.emit("close");
    }
  }

  it("flushes buffered live frames after replay, minus entries already sent", () => {
    const res = new FakeRes();
    const stream = openDoorStream("r", "p", res as unknown as ServerResponse);
    const entry = (seq: number) => ({ seq, id: `e${seq}`, at: 1, author: { kind: "host" as const, id: "host", name: "E" }, text: `t${seq}` });
    stream.buffer!.push({ kind: "entry", entry: entry(2) }, { kind: "state", state: {} as never }, { kind: "entry", entry: entry(3) });
    writeFrame(stream, { kind: "entry", entry: entry(2) });
    goLive(stream, 2);
    expect(res.written.map((chunk) => JSON.parse(chunk.slice(6)).kind + (JSON.parse(chunk.slice(6)).entry?.seq ?? ""))).toEqual(["entry2", "state", "entry3"]);
    res.destroy();
  });

  it("sends a host file delete live as a deleted frame a 1.0.256 teammate reads, not a reset", () => {
    const res = new FakeRes();
    const stream = openDoorStream("r", "p", res as unknown as ServerResponse);
    goLive(stream, 0);
    broadcastDoorDeleted("r", ["f".repeat(24)], 3);
    const frames = res.written.map((chunk) => JSON.parse(chunk.slice(6)));
    expect(frames).toEqual([{ kind: "deleted", ids: ["f".repeat(24)], count: 3 }]);
    const older = z.object({ kind: z.literal("deleted"), ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{24}$/)).max(5_000) });
    expect(older.safeParse(frames[0]).success).toBe(true);
    res.destroy();
  });

  it("cuts a reader whose stalled catch-up holds over 1 MB of live frames", () => {
    const res = new FakeRes();
    openDoorStream("r", "p", res as unknown as ServerResponse);
    const entry = (seq: number) => ({ seq, id: `e${seq}`, at: 1, author: { kind: "host" as const, id: "host", name: "E" }, text: "x".repeat(20_000), files: [] });
    for (let seq = 1; seq <= 60 && !res.destroyed; seq++) broadcastDoorEntry("r", entry(seq) as never);
    expect(res.destroyed).toBe(true);
    expect(res.written).toEqual([]);
  });

  it("destroys a removed person's stream socket once the ended flush deadline passes", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const res = new FakeRes();
      const socket = { destroy: vi.fn(), once: vi.fn() };
      Object.assign(res, { socket, end: (chunk: string) => res.written.push(chunk) });
      openDoorStream("r", "p", res as unknown as ServerResponse);
      endDoorPerson("r", "p");
      expect(res.written.at(-1)).toBe(`data: {"kind":"ended"}

`);
      vi.advanceTimersByTime(ENDED_FLUSH_MS - 1);
      expect(socket.destroy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(socket.destroy).toHaveBeenCalledOnce();
    } finally {
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("sends a comment heartbeat every 15 s and cuts a reader past 1 MB behind", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const res = new FakeRes();
      const stream = openDoorStream("r", "p", res as unknown as ServerResponse);
      goLive(stream, 0);
      vi.advanceTimersByTime(HEARTBEAT_MS * 2);
      expect(res.written).toEqual([": ping\n\n", ": ping\n\n"]);
      res.writableLength = MAX_BACKLOG_BYTES + 1;
      vi.advanceTimersByTime(HEARTBEAT_MS);
      expect(res.destroyed).toBe(true);
      vi.advanceTimersByTime(HEARTBEAT_MS * 4);
      expect(res.written).toHaveLength(3);
    } finally {
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });
});

describe("send", () => {
  it("commits and broadcasts only: 0 sendTurn, generateText, loopback or worker calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    const watch = await openStream(group.hosted.roomId, joon.key, 0);
    await watch.until((frames) => frames.length >= 2);
    const res = await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "  @Wink lunch?\r\n " }, { key: mina.key });
    expect(res.body).toEqual({ entry: { seq: 1, id: expect.any(String), at: expect.any(Number), author: { kind: "person", id: mina.personId, name: "Mina" }, text: "@Wink lunch?", responderIds: [] } });
    const reply = await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "@everyone yes", replyToId: res.body.entry.id }, { key: joon.key });
    const frames = await watch.until((all) => all.length >= 4);
    expect(frames.slice(1)).toEqual([{ kind: "steps" }, { kind: "entry", entry: res.body.entry }, { kind: "entry", entry: reply.body.entry }]);
    expect(recentRoomEntries(group.hosted.roomId, 5).map((entry) => ({ seq: entry.seq, id: entry.id, at: entry.at, author: entry.author, text: entry.text, responderIds: entry.responderIds, ...(entry.replyToId ? { replyToId: entry.replyToId } : {}) })))
      .toEqual([res.body.entry, reply.body.entry]);
    expect(store.messagesFor(group.threadId).map((message) => [message.origin, message.text])).toEqual([["person", "@Wink lunch?"], ["person", "@everyone yes"]]);
    expect(roomAsks(group.hosted.roomId, ["held", "queued", "running", "stopping", "done", "failed", "cancelled"])).toEqual([]);
    for (const spy of [deps.dispatch, deps.instance, deps.stopTurn, deps.endSession, roomAskHooks.words!, fetchSpy, ...Object.values(engine)]) expect(spy).not.toHaveBeenCalled();
    watch.close();
  });

  /** A send whose body arrives in two parts, with `between` run while it uploads. */
  function slowSend(group: HostedGroup, key: string, between: () => void): Promise<Reply> {
    return new Promise((resolve) => {
      const req = request({
        host: "127.0.0.1", port: relayPort, method: "POST", path: `/room/v1/rooms/${group.hosted.roomId}/send`, agent: false,
        headers: { host: HOST, origin: ORIGIN, authorization: `Bearer ${key}`, "content-type": "application/json" },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      // Remove and revoke cut this socket too; a cut reads as status 0.
      req.on("error", () => resolve({ status: 0, headers: {}, body: null }));
      req.write('{"text":');
      setTimeout(() => {
        between();
        req.end('"too late"}');
      }, 50);
    });
  }

  it("refuses a send whose room was deleted while its body was uploading", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    expect((await slowSend(group, key, () => store.deleteGroup(group.id))).status).toBe(404);
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
  });

  /** Deletes rows straight from rooms.db, so no stream or socket is cut. */
  function dropRows(sql: string, ...params: string[]): void {
    const db = new DatabaseSync(join(DATA_DIR, "rooms.db"));
    db.prepare(sql).run(...params);
    db.close();
  }

  for (const [what, cut, drop] of [
    ["revoked", revokeGuestKeys, "DELETE FROM guest_keys WHERE room_id = ? AND person_id = ?"],
    ["removed", removeRoomPerson, "DELETE FROM people WHERE room_id = ? AND id = ?"],
  ] as const) {
    it(`commits nothing when the key is ${what} while a send body uploads`, async () => {
      const group = peopleRoom();
      const mina = await joined(group, "Mina");
      const joon = await joined(group, "Joon");
      const watch = await openStream(group.hosted.roomId, joon.key, 0);
      await watch.until((frames) => frames.length >= 1);
      const quiet = await slowSend(group, mina.key, () => dropRows(drop, group.hosted.roomId, mina.personId));
      expect(quiet).toMatchObject({ status: 401, body: { error: "unauthorized" } });
      const second = await joined(group, "Mina2");
      const cutOff = await slowSend(group, second.key, () => cut(group.hosted.roomId, second.personId));
      expect([0, 401]).toContain(cutOff.status);
      expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
      expect(store.messagesFor(group.threadId)).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(watch.frames.filter((frame) => frame.kind === "entry")).toEqual([]);
      watch.close();
    });
  }

  it("dedupes a retried sendId and refuses its reuse for other text", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    const sendId = "send-0123456789abcdef";
    const first = await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "hi", sendId }, { key });
    const again = await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "hi", sendId }, { key });
    expect(again.body).toEqual(first.body);
    expect(await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "bye", sendId }, { key })).toMatchObject({ status: 409, body: { error: "sendId was used for another message" } });
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "hi", sendId: "short" }, { key })).body).toEqual({ error: "bad sendId" });
    expect(recentRoomEntries(group.hosted.roomId, 5).map((entry) => entry.text)).toEqual(["hi"]);
  });

  it("cuts oversized bodies before parse and refuses bad lines", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    const path = `/room/v1/rooms/${group.hosted.roomId}/send`;
    expect(await post(path, { text: "x".repeat(160 * 1024) }, { key })).toMatchObject({ status: 413, body: { error: "too large" } });
    expect((await call(path, { method: "POST", key, body: "{" })).body).toEqual({ error: "bad request" });
    expect((await post(path, { text: 5 }, { key })).body).toEqual({ error: "bad request" });
    expect(await post(path, { text: "   " }, { key })).toMatchObject({ status: 400, body: { error: "message is empty" } });
    expect(await post(path, { text: "<attached-file>x" }, { key })).toMatchObject({ status: 400, body: { error: "team rooms don't take attachments" } });
    expect((await post(path, { text: "y".repeat(20_000) }, { key })).body.entry.text).toHaveLength(20_000);
    expect(recentRoomEntries(group.hosted.roomId, 5)).toHaveLength(1);
  });

  it("refuses a fresh line past the limit and keeps none of it, while a retry of a committed one finds its entry", async () => {
    const group = peopleRoom();
    const { key } = await joined(group, "Mina");
    const path = `/room/v1/rooms/${group.hosted.roomId}/send`;
    const long = `${"가".repeat(20_000)} and the tail.`;
    expect(await post(path, { text: long, sendId: "send-fresh-0123456789" }, { key })).toMatchObject({ status: 413, body: { error: "too large" } });
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
    for (const [sendId, cut] of [["send-older-0123456789", 4_000], ["send-capped-012345678", 20_000]] as const) {
      const first = await post(path, { text: "가".repeat(cut), sendId }, { key });
      expect(await post(path, { text: long, sendId }, { key })).toMatchObject({ status: 200, body: first.body });
    }
    expect(recentRoomEntries(group.hosted.roomId, 5)).toHaveLength(2);
  });
});

describe("files", () => {
  const upload = (roomId: string, key: string, body: string | Buffer, name = "notes.txt") => call(`/room/v1/rooms/${roomId}/files?uploadId=${randomBytes(12).toString("base64url")}&name=${name}`, { method: "POST", key, body });

  it("open only to current members of that room, before any read", async () => {
    const a = peopleRoom("A");
    const b = peopleRoom("B");
    const mina = await joined(a, "Mina");
    const pat = await joined(a, "Pat");
    const joe = await joined(b, "Joe");
    const up = await upload(a.hosted.roomId, mina.key, "hello team");
    expect(up).toMatchObject({ status: 200, body: { file: { name: "notes.txt", type: "text/plain", bytes: 10 } } });
    const path = `/room/v1/rooms/${a.hosted.roomId}/files/${up.body.file.id}`;
    expect(await call(path, { key: pat.key })).toMatchObject({
      status: 200,
      body: "hello team",
      headers: { "content-type": "application/octet-stream", "content-disposition": expect.stringMatching(/^attachment;/), "x-content-type-options": "nosniff" },
    });
    expect((await call(`${path}/preview`, { key: pat.key })).status).toBe(404);
    expect(await call(path, { key: joe.key })).toMatchObject({ status: 404, body: { error: "not found" } });
    expect(await call(`/room/v1/rooms/${b.hosted.roomId}/files/${up.body.file.id}`, { key: joe.key })).toMatchObject({ status: 404, body: { error: "not found" } });
    expect(await call(path)).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    for (const method of ["HEAD", "PUT", "POST"]) expect((await call(path, { method, key: mina.key, headers: { origin: ORIGIN } })).status, method).toBe(404);
    expect((await call(path, { method: "DELETE", key: mina.key, headers: { origin: ORIGIN } })).status).toBe(403);
    expect((await call(`/room/v1/rooms/${a.hosted.roomId}/files`, { key: mina.key })).status).toBe(404);
    expect((await upload(b.hosted.roomId, mina.key, "wrong room")).status).toBe(404);
    removeRoomPerson(a.hosted.roomId, mina.personId);
    expect(await call(path, { key: mina.key })).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect((await upload(a.hosted.roomId, mina.key, "after remove")).status).toBe(401);
    revokeGuestKeys(a.hosted.roomId, pat.personId);
    expect((await call(path, { key: pat.key })).status).toBe(401);
  });

  it("shows only posted files and shared links from this group's lines to a current member", async () => {
    const group = peopleRoom();
    const roomId = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const pat = await joined(peopleRoom("Other"), "Pat");
    const { file } = (await upload(roomId, mina.key, "report")).body;
    const page = (await upload(roomId, mina.key, "<h1>Hello</h1>", "plan.html")).body.file;
    await upload(roomId, mina.key, "not posted", "private.txt");
    hostedSend(group, { kind: "person", id: mina.personId }, "report", undefined, undefined, [file.id]);
    const { entry } = writeRoomEntry(store, group, { author: { kind: "bot", id: "nova", name: "Nova" }, text: "[plan](C:/work/plan.html)" });
    linkRoomFiles(store, group, entry, { "C:/work/plan.html": page });
    const path = `/room/v1/rooms/${roomId}/media`;
    const read = async () => (await call(path, { key: mina.key })).body;
    expect(await read()).toMatchObject({ files: [{ id: page.id }, { id: file.id }] });
    expect((await call(path, { key: pat.key })).status).toBe(404);
    await deleteRoomFile(roomId, file.id);
    expect(await read()).toMatchObject({ files: [{ id: page.id }] });
    removeRoomPerson(roomId, mina.personId);
    expect((await call(path, { key: mina.key })).status).toBe(401);
  });

  it("tell a teammate who was away which files the host deleted", async () => {
    const group = peopleRoom();
    const roomId = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const up = await upload(roomId, mina.key, "old notes");
    await deleteRoomFile(roomId, up.body.file.id);
    const stream = await openStream(roomId, mina.key, 0);
    const frames = await stream.until((all) => all.some((frame) => frame.kind === "deleted"));
    expect(frames.find((frame) => frame.kind === "deleted")).toEqual({ kind: "deleted", ids: [up.body.file.id], count: 1 });
    await shut(stream);
  });

  it("send a returning teammate only the deletions past the count it holds", async () => {
    const group = peopleRoom();
    const roomId = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const first = await upload(roomId, mina.key, "old notes");
    const second = await upload(roomId, mina.key, "new notes");
    await deleteRoomFile(roomId, first.body.file.id);
    await deleteRoomFile(roomId, second.body.file.id);
    const deletedAfter = async (seen: number) => {
      const stream = await openStream(roomId, mina.key, `999&deleted=${seen}`);
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "reset"));
      await shut(stream);
      return frames.find((frame) => frame.kind === "deleted");
    };
    expect(await deletedAfter(1)).toEqual({ kind: "deleted", ids: [second.body.file.id], count: 2 });
    expect(await deletedAfter(2)).toBeUndefined();
    expect(await deletedAfter(9)).toEqual({ kind: "deleted", ids: [second.body.file.id, first.body.file.id], count: 2 });
    const older = z.object({ kind: z.literal("deleted"), ids: z.array(z.string()).max(5_000) });
    expect(older.parse({ kind: "deleted", ids: ["a"], count: 2 })).toEqual({ kind: "deleted", ids: ["a"] });
  });

  it("ride on a send to every reader; someone else's file, an empty line and a reused sendId are refused", async () => {
    const group = peopleRoom();
    const roomId = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const pat = await joined(group, "Pat");
    const mine = await upload(roomId, mina.key, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]), "cat.png");
    const theirs = await upload(roomId, pat.key, "pat's notes");
    expect([mine.status, theirs.status]).toEqual([200, 200]);
    expect(mine.body.file).toMatchObject({ type: "image/png", bytes: 16 });
    const stream = await openStream(roomId, pat.key, 0);
    const path = `/room/v1/rooms/${roomId}/send`;
    const sendId = "send-with-a-file-0001";
    const sent = await post(path, { text: "", fileIds: [mine.body.file.id], sendId }, { key: mina.key });
    expect(sent).toMatchObject({ status: 200, body: { entry: { text: "", files: [mine.body.file] } } });
    await stream.until((frames) => frames.some((frame) => frame.kind === "entry" && frame.entry.files?.[0]?.id === mine.body.file.id));
    expect((await post(path, { text: "", fileIds: [mine.body.file.id], sendId }, { key: mina.key })).body).toEqual(sent.body);
    expect(await post(path, { text: "", sendId }, { key: mina.key })).toMatchObject({ status: 409, body: { error: "sendId was used for another message" } });
    expect(await post(path, { text: "look", fileIds: [theirs.body.file.id] }, { key: mina.key })).toMatchObject({ status: 404, body: { error: "no such file in this room" } });
    expect(await post(path, { text: " ", fileIds: [] }, { key: mina.key })).toMatchObject({ status: 400, body: { error: "message is empty" } });
    expect(await post(path, { text: "x", fileIds: "nope" }, { key: mina.key })).toMatchObject({ status: 400, body: { error: "bad request" } });
    expect(await post(path, { text: "x", fileIds: [mine.body.file.id, 1] }, { key: mina.key })).toMatchObject({ status: 400, body: { error: "bad request" } });
    expect(recentRoomEntries(roomId, 5).map((entry) => entry.files?.map((file) => file.id))).toEqual([[mine.body.file.id]]);
    expect(store.messagesFor(group.threadId).at(-1)).toMatchObject({ roomFiles: [mine.body.file] });
    const batch = { text: "x", fileIds: Array.from({ length: 51 }, () => mine.body.file.id), sendId: "send-with-many-files" };
    const many = await post(path, batch, { key: mina.key, headers: { "x-orbit-room-many-files": "1" } });
    expect(many.status).toBe(200);
    expect(many.body.entry.files).toHaveLength(51);
    expect((await post(path, batch, { key: mina.key })).body.entry.files).toHaveLength(50);
    expect(recentRoomEntries(roomId, 1)[0]!.files).toHaveLength(51);
    expect(recentRoomEntries(roomId, 1)[0]?.files?.map((file) => file.id)).toEqual(batch.fileIds);
    const preview = await call(`/room/v1/rooms/${roomId}/files/${mine.body.file.id}/preview`, { key: pat.key });
    expect(preview.headers).toMatchObject({ "content-type": "image/png", "content-disposition": expect.stringMatching(/^inline;/), "x-content-type-options": "nosniff" });
    await shut(stream);
  });
});

describe("remove, leave and revoke", () => {
  it("remove deletes the key, sends ended, closes streams and keep-alive sockets", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    const streams = [await openStream(group.hosted.roomId, mina.key, 0), await openStream(group.hosted.roomId, mina.key, 0)];
    const other = await openStream(group.hosted.roomId, joon.key, 0);
    await Promise.all([...streams, other].map((stream) => stream.until((frames) => frames.length >= 2)));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key, agent })).status).toBe(200);
    const [socket] = Object.values(agent.freeSockets).flat() as Socket[];
    const cut = new Promise((resolve) => socket!.once("close", resolve));
    expect(removeRoomPerson(group.hosted.roomId, mina.personId)).toBe(true);
    for (const stream of streams) {
      expect(kinds(await stream.until((frames) => frames.at(-1)?.kind === "ended"))).toEqual(["state", "steps", "ended"]);
      await stream.closed;
    }
    await cut;
    const seen = await other.until((frames) => frames.length >= 3);
    expect(seen[2]).toMatchObject({ kind: "state", state: { people: [{ id: joon.personId, name: "Joon" }] } });
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key })).status).toBe(401);
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/send`, { text: "still here?" }, { key: mina.key })).status).toBe(401);
    expect(recentRoomEntries(group.hosted.roomId, 5)).toEqual([]);
    agent.destroy();
    other.close();
  });

  it.each(["remove", "leave"])("%s stops that person's running request", async (how) => {
    const wink = store.patchBot(store.createBot().id, { name: "Wink" })!.id;
    const group = store.createGroup("Team", [wink], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
    const mina = await joined(group, "Mina");
    const { ask } = hostedSend(group, { kind: "person", id: mina.personId }, "@Wink fix the build");
    expect(startAsk(ask!.id)).toBe(true);
    if (how === "remove") expect(removeRoomPerson(group.hosted.roomId, mina.personId)).toBe(true);
    else expect((await post(`/room/v1/rooms/${group.hosted.roomId}/leave`, {}, { key: mina.key })).status).toBe(200);
    expect(deps.stopTurn).toHaveBeenCalledWith(expect.objectContaining({ id: ask!.id, state: "stopping" }), expect.any(Function));
    await vi.waitFor(() => expect(askById(ask!.id)!.state).toBe("cancelled"));
    expect(recentRoomEntries(group.hosted.roomId, 5).at(-1)).toMatchObject({ author: { kind: "bot", id: wink }, text: "Cancelled." });
  });

  it("revoke ends the person's streams and their key", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, mina.key, 0);
    await stream.until((frames) => frames.length >= 2);
    expect(revokeGuestKeys(group.hosted.roomId, mina.personId)).toBe(true);
    expect(kinds(await stream.until((frames) => frames.at(-1)?.kind === "ended"))).toEqual(["state", "steps", "ended"]);
    await stream.closed;
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key })).status).toBe(401);
  });

  it("leave answers, then ends the person's streams and key", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, mina.key, 0);
    await stream.until((frames) => frames.length >= 2);
    expect(await post(`/room/v1/rooms/${group.hosted.roomId}/leave`, {}, { key: mina.key })).toMatchObject({ status: 200, body: { ok: true } });
    expect(kinds(await stream.until((frames) => frames.at(-1)?.kind === "ended"))).toEqual(["state", "steps", "ended"]);
    expect(roomPeople(group.hosted.roomId)).toEqual([]);
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/leave`, {}, { key: mina.key })).status).toBe(401);
  });
});

describe("wiring", () => {
  const source = (file: string) => readFileSync(join(import.meta.dirname, "..", file), "utf8");

  it("index.ts mounts the door on the gate and 404s loopback /room", () => {
    const index = source("index.ts");
    expect(index).toContain("room: handleRoomDoor,");
    expect(index).toContain("configureRoomDoor({ store,");
    expect(index).toMatch(/if \(!relay && roomDoorPath\(path\)\) return json\(res, 404, \{ error: "not found" \}\);/);
  });
});


describe("own name", () => {
  it("cleans and numbers the caller's name and limits changes", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const other = await joined(group, "민아");
    const path = `/room/v1/rooms/${group.hosted.roomId}/name`;
    const rename = (name: unknown) => post(path, { name }, { key: mina.key });
    expect((await rename("@민아")).body).toEqual({ name: "민아 2" });
    expect((await rename("민아 2")).body).toEqual({ name: "민아 2" });
    expect((await rename("")).body).toEqual({ name: "Guest" });
    expect(roomPeople(group.hosted.roomId).find((person) => person.id === other.personId)?.name).toBe("민아");
    expect((await rename(12)).status).toBe(400);
    expect((await call(path, { key: mina.key })).status).toBe(404);
    expect((await post(path, { name: "x" })).status).toBe(401);
    for (let i = 0; i < 10; i++) await rename("Guest");
    expect((await rename("Guest")).status).toBe(429);
  });

  it("pushes renamed people to both live viewers", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const other = await joined(group, "Daniel");
    const streams = await Promise.all([openStream(group.hosted.roomId, mina.key, 0), openStream(group.hosted.roomId, other.key, 0)]);
    try {
      expect((await post(`/room/v1/rooms/${group.hosted.roomId}/name`, { name: "민아" }, { key: mina.key })).status).toBe(200);
      for (const stream of streams) {
        const frames = await stream.until((frames) => frames.some((frame) => frame.kind === "state" && frame.state.people.some((person) => person.name === "민아")));
        expect(Buffer.byteLength(JSON.stringify(frames.at(-1)))).toBeLessThan(256 * 1024);
      }
    } finally {
      streams.forEach((stream) => stream.close());
    }
  });

  it("pushes a profile rename without a group edit", async () => {
    let host = "Edward";
    configureRoomDoor({ store, hostName: () => host });
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, mina.key, 0);
    try {
      expect(typeof roomDoor.hostNameChanged).toBe("function");
      host = "에드워드";
      roomDoor.hostNameChanged();
      await stream.until((frames) => frames.some((frame) => frame.kind === "state" && frame.state.host === host));
    } finally {
      stream.close();
    }
  });

  it("pushes a member bot's new face to live viewers", async () => {
    const wink = store.patchBot(store.createBot().id, { name: "Wink", mascotStyle: "icon-21" })!;
    const group = store.createGroup("Crew", [wink.id], false, undefined, undefined, { roomId: createRoom("Crew").id }) as HostedGroup;
    const mina = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, mina.key, 0);
    try {
      store.patchBot(wink.id, { mascotStyle: "icon-11" });
      await stream.until((frames) => frames.some((frame) => frame.kind === "state" && frame.state.bots.some((bot) => bot.mascotStyle === "icon-11")));
    } finally {
      stream.close();
    }
  });
});

describe("reactions", () => {
  const hostLine = (group: HostedGroup, text: string) => writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Edward" }, text });
  const react = (group: HostedGroup, key: string, entryId: string, emoji: string) => post(`/room/v1/rooms/${group.hosted.roomId}/react`, { entryId, emoji }, { key });
  type Reactions = { kind: "reactions"; reset?: boolean; lines: Array<{ id: string; marks: Array<{ emoji: string; by: string }> }> };
  const reactionFrames = (frames: DoorFrame[]) => frames.filter((frame) => frame.kind === "reactions") as Reactions[];
  const marksOf = (frames: DoorFrame[], id: string) => reactionFrames(frames).flatMap((frame) => frame.lines).filter((line) => line.id === id).at(-1)?.marks;

  it("applies repeated requests for the same mark once", async () => {
    const group = peopleRoom();
    const { entry } = hostLine(group, "hello");
    const { key, personId } = await joined(group, "Mina");
    const set = (on: boolean) => post(`/room/v1/rooms/${group.hosted.roomId}/react`, { entryId: entry.id, emoji: "👍", on }, { key });
    for (const on of [true, true, false, false]) {
      expect((await set(on)).body.marks).toEqual(on ? [{ emoji: "👍", by: `person:${personId}` }] : []);
    }
  });

  it("carries Mina's 👍 on the host's line to the host and every teammate, and a second tap removes it everywhere", async () => {
    const group = peopleRoom();
    const { entry, message } = hostLine(group, "PR #1304 머지했어요");
    const mina = await joined(group, "Mina Park");
    const seoyeon = await joined(group, "이서연");
    const streams = await Promise.all([openStream(group.hosted.roomId, mina.key, 0, true), openStream(group.hosted.roomId, seoyeon.key, 0, true)]);
    try {
      expect(await react(group, mina.key, entry.id, "👍")).toMatchObject({ status: 200, body: { marks: [{ emoji: "👍", by: `person:${mina.personId}` }] } });
      expect(store.messagesFor(group.threadId).find((row) => row.id === message.id)?.reactions).toEqual([{ emoji: "👍", by: `person:${mina.personId}` }]);
      for (const stream of streams) await stream.until((frames) => marksOf(frames, entry.id)?.length === 1);
      expect((await react(group, mina.key, entry.id, "👍")).body.marks).toEqual([]);
      for (const stream of streams) await stream.until((frames) => marksOf(frames, entry.id)?.length === 0);
      expect(store.messagesFor(group.threadId).find((row) => row.id === message.id)?.reactions).toBeUndefined();
      store.toggleReaction(group.threadId, message.id, "❤️", "user");
      for (const stream of streams) await stream.until((frames) => marksOf(frames, entry.id)?.[0]?.by === "host");
    } finally {
      await Promise.all(streams.map(shut));
    }
  });

  it("carries a bot's reaction on a teammate's line to every joined teammate as that bot", async () => {
    const group = peopleRoom();
    const bot = store.createBot();
    const mina = await joined(group, "Mina Park");
    const seoyeon = await joined(group, "이서연");
    const { entry, message } = writeRoomEntry(store, group, { author: { kind: "person", id: mina.personId, name: "Mina Park" }, text: "배포 끝났어요" });
    const streams = await Promise.all([openStream(group.hosted.roomId, mina.key, 0, true), openStream(group.hosted.roomId, seoyeon.key, 0, true)]);
    try {
      store.toggleReaction(group.threadId, message.id, "🎉", bot.id);
      for (const stream of streams) await stream.until((frames) => marksOf(frames, entry.id)?.[0]?.by === `bot:${bot.id}`);
    } finally {
      await Promise.all(streams.map(shut));
    }
  });

  it("starts every stream with all reactions on its lines, so 20 survive a reconnect", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina Park");
    const ids: string[] = [];
    for (let index = 0; index < 20; index++) {
      const { entry } = hostLine(group, `line ${index}`);
      ids.push(entry.id);
      expect((await react(group, mina.key, entry.id, "🔥")).status).toBe(200);
    }
    const stream = await openStream(group.hosted.roomId, mina.key, 20, true);
    try {
      const frames = await stream.until((frames) => reactionFrames(frames).length > 0);
      expect(kinds(frames)[0]).toBe("state");
      const [first] = reactionFrames(frames);
      expect(first!.reset).toBe(true);
      expect(first!.lines.map((line) => line.id)).toEqual(ids);
    } finally {
      await shut(stream);
    }
  });

  it("starts every stream with the room's copies of linked files, and drops one deleted in Media", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina Park");
    const { entry } = writeRoomEntry(store, group, { author: { kind: "bot", id: "b1", name: "Wink" }, text: "See [the plan](C:/w/plan.html)" });
    const file = await saveRoomStream(Readable.from([Buffer.from("plan")]), 4, group.hosted.roomId, { owner: "host", name: "plan.html", uploadId: "plan-html".padEnd(16, "-") });
    expect(linkRoomFiles(store, group, entry, { "C:/w/plan.html": file })).toBe(true);
    const stream = await openStream(group.hosted.roomId, mina.key, entry.seq, true);
    const links = (frames: DoorFrame[]) => frames.filter((frame) => frame.kind === "links");
    try {
      expect(links(await stream.until((frames) => links(frames).length > 0))).toEqual([{ kind: "links", reset: true, lines: [{ id: entry.id, links: { "C:/w/plan.html": file } }] }]);
      unlinkRoomFile(store, group, file.id);
      expect(links(await stream.until((frames) => links(frames).length > 1))[1]).toEqual({ kind: "links", lines: [{ id: entry.id, links: {} }] });
    } finally {
      await shut(stream);
    }
  });

  it("keeps a teammate's card of a question to several bots in step: who thinks, each answer before its line, the end, and a card taken back", async () => {
    const group = peopleRoom();
    let live: LiveCouncil[] = [];
    configureRoomDoor({ store, hostName: () => "Edward", councils: () => live });
    const mina = await joined(group, "Mina Park");
    const seats = [{ botId: "b1", name: "Atlas" }, { botId: "b2", name: "Juno" }];
    const { entry, message } = writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Edward" }, text: "@everyone train or bus?" });
    store.patchMessage(group.threadId, message.id, { council: { seats } });
    live = [{ id: message.id, seats: { b1: "asked", b2: "asked" } }];
    const stream = await openStream(group.hosted.roomId, mina.key, entry.seq, true);
    const cards = (frames: DoorFrame[]) => frames.flatMap((frame) => (frame.kind === "councils" ? frame.lines : []));
    const next = async (count: number) => cards(await stream.until((frames) => cards(frames).length >= count))[count - 1];
    try {
      expect(await next(1)).toEqual({ id: entry.id, council: { seats }, answers: [], live: { seats: { b1: "asked", b2: "asked" } } });
      live = [{ id: message.id, seats: { b2: "asked" } }];
      const row = store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "**Train**\n\nFaster.", from: { botId: "b1", name: "Atlas", color: "blue" }, turnLineId: message.id, vote: { pick: "train", decision: "Train", reason: "Faster." } });
      publishTurnAnswer(store, group, group.threadId, { id: "b1", name: "Atlas" }, store.messagesFor(group.threadId).findIndex(({ id }) => id === row.id), undefined, entry.id, entry.id);
      const answerId = store.row(group.threadId, row.id)!.roomEntryId!;
      const answers = [{ id: answerId, botId: "b1", vote: { pick: "train", decision: "Train", reason: "Faster." } }];
      expect(await next(2)).toEqual({ id: entry.id, council: { seats }, answers, live: { seats: { b2: "asked" } } });
      const order = (await stream.until((frames) => frames.some((frame) => frame.kind === "entry" && frame.entry.id === answerId))).filter((frame) => frame.kind === "entry" || frame.kind === "councils");
      expect(order.at(-1)!.kind).toBe("entry");
      live = [];
      roomCouncilsChanged(group);
      expect(await next(3)).toEqual({ id: entry.id, council: { seats }, answers });
      live = [{ id: message.id, seats: { b2: "work" } }];
      roomCouncilsChanged(group);
      await next(4);
      store.patchMessage(group.threadId, message.id, { council: undefined });
      live = [];
      roomCouncilsChanged(group);
      expect(await next(5)).toEqual({ id: entry.id, council: { seats: [] }, answers: [] });
      roomCouncilsChanged(group);
      expect(cards(stream.frames)).toHaveLength(5);
    } finally {
      await shut(stream);
    }
  });

  it("takes a card back from a teammate who joined after its last change, and keeps keys out of model names", async () => {
    const group = peopleRoom();
    let live: LiveCouncil[] = [];
    configureRoomDoor({ store, hostName: () => "Edward", councils: () => live });
    const mina = await joined(group, "Mina Park");
    const seats = [{ botId: "b1", name: "Atlas" }, { botId: "b2", name: "Juno" }];
    const { entry, message } = writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Edward" }, text: "@everyone build it or wait?" });
    store.patchMessage(group.threadId, message.id, { council: { seats } });
    const said = writeRoomEntry(store, group, { author: { kind: "bot", id: "b1", name: "Atlas" }, text: "**Wait**" });
    const key = "sk-ant-api03-" + "abcdefghij0123456789".repeat(4);
    store.patchMessage(group.threadId, said.message.id, { turnLineId: message.id, vote: { pick: "wait", decision: "Wait", model: `small ${key}` } });
    live = [{ id: message.id, seats: { b2: "work" } }];
    const stream = await openStream(group.hosted.roomId, mina.key, said.entry.seq, true);
    const cards = (frames: DoorFrame[]) => frames.flatMap((frame) => (frame.kind === "councils" ? frame.lines : []));
    try {
      const [first] = cards(await stream.until((frames) => cards(frames).length >= 1));
      expect(first!.answers[0]!.vote.model).toContain("small");
      expect(JSON.stringify(first)).not.toContain(key);
      store.patchMessage(group.threadId, message.id, { council: undefined });
      live = [];
      roomCouncilsChanged(group);
      expect(cards(await stream.until((frames) => cards(frames).length >= 2))[1]).toEqual({ id: entry.id, council: { seats: [] }, answers: [] });
    } finally {
      await shut(stream);
    }
  });

  it("shows a teammate the card without a bot that lost its seat, and that bot's answer as a normal line", async () => {
    const group = peopleRoom();
    let live: LiveCouncil[] = [];
    configureRoomDoor({ store, hostName: () => "Edward", councils: () => live });
    const replies = new RoomReplies(store, () => roomCouncilsChanged(group));
    const mina = await joined(group, "Mina Park");
    const [atlas, juno, pearl] = [{ botId: "b1", name: "Atlas" }, { botId: "b2", name: "Juno" }, { botId: "b3", name: "Pearl" }];
    const { entry, message } = writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Edward" }, text: "@everyone train or bus?" });
    store.patchMessage(group.threadId, message.id, { council: { seats: [atlas, juno, pearl] } });
    live = [{ id: message.id, seats: { b1: "asked", b2: "asked", b3: "asked" } }];
    const stream = await openStream(group.hosted.roomId, mina.key, entry.seq, true);
    const cards = (frames: DoorFrame[]) => frames.flatMap((frame) => (frame.kind === "councils" ? frame.lines : []));
    const next = async (count: number) => cards(await stream.until((frames) => cards(frames).length >= count))[count - 1];
    try {
      expect((await next(1))!.council.seats).toEqual([atlas, juno, pearl]);
      live = [{ id: message.id, seats: { b1: "asked", b2: "asked" } }];
      replies.leaveCouncil(group.id, group.threadId, message.id, pearl.botId);
      expect(await next(2)).toEqual({ id: entry.id, council: { seats: [atlas, juno] }, answers: [], live: { seats: { b1: "asked", b2: "asked" } } });
      const row = store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "**Bus**", from: { ...pearl, color: "blue" }, turnLineId: message.id });
      publishTurnAnswer(store, group, group.threadId, { id: pearl.botId, name: pearl.name }, store.messagesFor(group.threadId).findIndex(({ id }) => id === row.id), undefined, entry.id, entry.id);
      const answerId = store.row(group.threadId, row.id)!.roomEntryId!;
      const frames = await stream.until((all) => all.some((frame) => frame.kind === "entry" && frame.entry.id === answerId));
      expect(cards(frames)).toHaveLength(2);
      live = [];
      replies.leaveCouncil(group.id, group.threadId, message.id, juno.botId);
      expect(await next(3)).toEqual({ id: entry.id, council: { seats: [] }, answers: [] });
    } finally {
      await shut(stream);
    }
  });

  it("sends an empty reset frame when no line has a reaction", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina Park");
    const stream = await openStream(group.hosted.roomId, mina.key, 0, true);
    try {
      const frames = await stream.until((frames) => reactionFrames(frames).length > 0);
      expect(reactionFrames(frames)).toEqual([{ kind: "reactions", reset: true, lines: [] }]);
    } finally {
      await shut(stream);
    }
  });

  it("chunks the first reactions under 256 KB per frame", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina Park");
    for (let index = 0; index < 300; index++) {
      const { message } = hostLine(group, `line ${index}`);
      for (let mark = 0; mark < 20; mark++) store.toggleReaction(group.threadId, message.id, "👍", `person:p${String(mark).padStart(30, "0")}`);
    }
    const stream = await openStream(group.hosted.roomId, mina.key, 300, true);
    try {
      const frames = await stream.until((frames) => reactionFrames(frames).flatMap((frame) => frame.lines).length === 300);
      const chunks = reactionFrames(frames);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.map((chunk) => Boolean(chunk.reset))).toEqual([true, ...chunks.slice(1).map(() => false)]);
      for (const chunk of chunks) expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThan(256 * 1024);
    } finally {
      await shut(stream);
    }
  });

  it("refuses an unknown emoji 400 and an unknown line 404", async () => {
    const group = peopleRoom();
    const { entry } = hostLine(group, "hi");
    const mina = await joined(group, "Mina Park");
    expect(await react(group, mina.key, entry.id, "🦄")).toMatchObject({ status: 400 });
    expect(await react(group, mina.key, entry.id, "👍👍")).toMatchObject({ status: 400 });
    expect(await react(group, mina.key, "nope", "👍")).toMatchObject({ status: 404 });
    expect((await post(`/room/v1/rooms/${group.hosted.roomId}/react`, { entryId: entry.id }, { key: mina.key })).status).toBe(400);
    expect(store.messagesFor(group.threadId)[0]?.reactions).toBeUndefined();
  });

  it("refuses a person removed while the body uploads with 403", async () => {
    const group = peopleRoom();
    const { entry } = hostLine(group, "hi");
    const mina = await joined(group, "Mina Park");
    const status = await new Promise<number>((resolve) => {
      const req = request({
        host: "127.0.0.1", port: relayPort, method: "POST", path: `/room/v1/rooms/${group.hosted.roomId}/react`, agent: false,
        headers: { host: HOST, origin: ORIGIN, authorization: `Bearer ${mina.key}`, "content-type": "application/json" },
      }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", () => resolve(0));
      req.write('{"emoji":"👍",');
      setTimeout(() => {
        const db = new DatabaseSync(join(DATA_DIR, "rooms.db"));
        db.prepare("DELETE FROM people WHERE room_id = ? AND id = ?").run(group.hosted.roomId, mina.personId);
        db.close();
        req.end(`"entryId":"${entry.id}"}`);
      }, 50);
    });
    expect(status).toBe(403);
    expect(store.messagesFor(group.threadId)[0]?.reactions).toBeUndefined();
  });

  it("is a new frame kind and state key an older teammate drops without leaving the stream", () => {
    const id = z.string().regex(/^[\w-]{1,64}$/);
    const olderFrame = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("entry"), entry: z.object({ id }) }),
      z.object({ kind: z.literal("state"), state: z.object({ version: z.number(), roomName: z.string() }) }),
      z.object({ kind: z.literal("reset") }),
      z.object({ kind: z.literal("ended") }),
    ]);
    expect(olderFrame.safeParse({ kind: "reactions", reset: true, lines: [] }).success).toBe(false);
    const state = olderFrame.safeParse({ kind: "state", state: { version: 2, roomName: "Team", notice: { entryId: "e1", by: "host", at: 1 } } });
    expect(state.success && state.data.kind === "state" && "notice" in state.data.state).toBe(false);
  });
});

describe("notice", () => {
  const line = (group: HostedGroup, text: string) => writeRoomEntry(store, group, { author: { kind: "host", id: "host", name: "Edward" }, text }).entry;
  const pin = (group: HostedGroup, key: string, entryId: string | null) => post(`/room/v1/rooms/${group.hosted.roomId}/notice`, { entryId }, { key });
  const noticeOf = (frames: DoorFrame[]) => (frames.filter((frame) => frame.kind === "state").at(-1) as { state: { notice?: { entryId: string } } } | undefined)?.state.notice;

  it("lets anyone pin, replaces with the newest, and lets only the pinner or the host unpin", async () => {
    const group = peopleRoom("런치 준비 - Launch week");
    const first = line(group, "금요일 점심 12시\n장소: 2층\n늦으면 연락 주세요");
    const second = line(group, "PR #1304 머지했어요");
    const mina = await joined(group, "Mina Park");
    const daniel = await joined(group, "Daniel Cho");
    const stream = await openStream(group.hosted.roomId, daniel.key, 0, true);
    try {
      expect(await pin(group, mina.key, first.id)).toMatchObject({ status: 200, body: { notice: { entryId: first.id, by: `person:${mina.personId}` } } });
      await stream.until((frames) => noticeOf(frames)?.entryId === first.id);
      expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: daniel.key })).body.state.notice).toMatchObject({ entryId: first.id, by: `person:${mina.personId}`, at: expect.any(Number), text: first.text });
      expect((await pin(group, daniel.key, second.id)).status).toBe(200);
      expect(store.groups.find((candidate) => candidate.id === group.id)?.notice).toMatchObject({ entryId: second.id, by: `person:${daniel.personId}` });
      expect((await pin(group, mina.key, null)).status).toBe(403);
      expect(await pin(group, daniel.key, null)).toMatchObject({ status: 200, body: { notice: null } });
      await stream.until((frames) => noticeOf(frames) === undefined);
      expect((await pin(group, mina.key, "nope")).status).toBe(404);
      expect((await pin(group, mina.key, first.id)).status).toBe(200);
      store.patchGroup(group.id, { notice: undefined });
      expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: daniel.key })).body.state).not.toHaveProperty("notice");
    } finally {
      await shut(stream);
    }
  });

  it("sends a pin an older version saved with a private question as the answer alone", async () => {
    const group = peopleRoom();
    const old = line(group, "Re: “Which hall?”\nYes");
    const mina = await joined(group, "Mina Park");
    expect((await pin(group, mina.key, old.id)).status).toBe(200);
    const row = store.messagesFor(group.threadId).find((message) => message.roomEntryId === old.id)!;
    store.patchMessage(group.threadId, row.id, { answersCard: "card-1" });
    const seen = (await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key })).body;
    expect(seen.state.notice.text).toBe("Yes");
    expect(JSON.stringify(seen)).not.toContain("Which hall?");
  });

  it("sends a long pinned line's text as a 300-character preview", async () => {
    const group = peopleRoom();
    const long = line(group, "가".repeat(20_000));
    const mina = await joined(group, "Mina Park");
    expect((await pin(group, mina.key, long.id)).status).toBe(200);
    const text = (await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { key: mina.key })).body.state.notice.text as string;
    expect(text).toBe(`${"가".repeat(300)}…`);
  });
});
