import { readFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PHONE_RELAY_OFF } from "../../shared/relay-protocol.ts";
import { DATA_DIR } from "../config.ts";
import { createGroupRoutes } from "../group-routes.ts";
import { readBody } from "../http-helpers.ts";
import { PhoneAccess } from "../phone-access.ts";
import { relayVerdict } from "../phone-auth.ts";
import { isRelayRequest, markRelaySocket } from "../phone-relay/via.ts";
import { Store } from "../store.ts";
import { askById, closeAsksDb, configureRoomAsks, createAsk, type HostedGroup, type RoomAskDeps } from "./asks.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, roomPeople } from "./db.ts";
import { hostedRoomView } from "./guards.ts";
import { configureRoomDoor, handleRoomDoor } from "./door.ts";
import type { DoorFrame } from "./door-streams.ts";
import { roomFile, saveRoomStream } from "./files.ts";
import { closeInvitesDb, createInvite, joinRoom, ownerRoomCode, removeGuest, roomInvites } from "./invites.ts";
import { createPeopleOnlyRoom } from "./people-only.ts";
import { peopleRoute } from "./people-routes.ts";
import { linkRoomFiles } from "./shared-links.ts";
import { addVisitor, visitorByKey, visitorsSince } from "./visitors.ts";
import { guestLinkRoute } from "./visitor-routes.ts";
import { removeTestData } from "../testing/test-home.ts";
import { setTestTime } from "../testing/test-time.ts";

const HOST = "abcdefghijklmnop.wink.test";
const ORIGIN = `https://${HOST}`;
const BOT = "Bearer bot-token";
const CODE = /^wkr1:abcdefghijklmnop\.wink\.test:[\w-]{1,64}\.wki_[A-Za-z0-9_-]{43}$/;

let relayServer: Server;
let localServer: Server;
let relayPort = 0;
let localPort = 0;
let access: PhoneAccess;
let store: Store;
let relayHost: string | null = HOST;
let clock = Date.now();
const reached: string[] = [];

async function app(req: IncomingMessage, res: ServerResponse) {
  if (isRelayRequest(req) && (await access.gate(req, res)).handled) return;
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  reached.push(path);
  const deps = { store, relayHost: () => relayHost };
  if (await peopleRoute(req, res, req.method ?? "GET", path, deps)) return;
  if (await guestLinkRoute(res, req.method ?? "GET", path, { ...deps, botCaller: req.headers.authorization === BOT, body: () => readBody(req), hostName: () => "Edward", groupIsWorking: () => false })) return;
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

interface Reply {
  status: number;
  body: any;
}

function call(path: string, init: { method?: string; body?: unknown; relay?: boolean; key?: string; authorization?: string; device?: string; visitors?: boolean } = {}): Promise<Reply> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = init.relay ? { host: HOST, ...(method === "GET" ? {} : { origin: ORIGIN }) } : { host: "127.0.0.1" };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  if (init.device) headers["x-wink-device"] = init.device;
  if (init.visitors) headers["x-orbit-room-visitors"] = "1";
  if (init.authorization) headers.authorization = init.authorization;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: init.relay ? relayPort : localPort, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end(init.body === undefined ? undefined : JSON.stringify(init.body));
  });
}

const invite = (roomId: string, authorization?: string) => call(`/api/rooms/${roomId}/invites`, { method: "POST", authorization });
const remove = (roomId: string, personId: string, authorization?: string) => call(`/api/rooms/${roomId}/people/${personId}`, { method: "DELETE", authorization });
const letBack = (roomId: string, personId: string, authorization?: string) => call(`/api/rooms/${roomId}/people/${personId}/back`, { method: "POST", authorization });
const joinAs = (code: unknown, name: string, device?: string) => call("/room/v1/join", { method: "POST", relay: true, body: { code, name, device } });
const pcOf = (name: string) => `pc-${name.toLowerCase()}-0123456789abcdef`;

interface Stream {
  status: number;
  frames: DoorFrame[];
  closed: Promise<void>;
  until(test: (frames: DoorFrame[]) => boolean): Promise<DoorFrame[]>;
}

function openStream(roomId: string, key: string, device?: string): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const headers = { host: HOST, authorization: `Bearer ${key}`, ...(device ? { "x-wink-device": device } : {}) };
    const req = request({ host: "127.0.0.1", port: relayPort, path: `/room/v1/rooms/${roomId}/stream?after=0`, headers, agent: false }, (res) => {
      const stream: Stream = {
        status: res.statusCode ?? 0,
        frames: [],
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
      };
      let text = "";
      res.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        let cut: number;
        while ((cut = text.indexOf("\n\n")) >= 0) {
          const block = text.slice(0, cut);
          text = text.slice(cut + 2);
          if (!block.startsWith("data: ")) continue;
          const frame = JSON.parse(block.slice(6)) as DoorFrame;
          if (frame.kind !== "reactions" && frame.kind !== "status") stream.frames.push(frame);
        }
      });
      res.on("error", () => {});
      resolve(stream);
    });
    req.on("error", reject);
    req.end();
  });
}

function peopleRoom(name = "Team"): HostedGroup {
  return store.createGroup(name, [], false, undefined, undefined, { roomId: createPeopleOnlyRoom(name).id }) as HostedGroup;
}

async function joined(group: HostedGroup, name: string): Promise<{ key: string; personId: string }> {
  const { body } = await invite(group.hosted.roomId);
  const res = await joinAs(body.code, name, pcOf(name));
  expect(res.status).toBe(200);
  return { key: res.body.key, personId: res.body.person.id };
}

const close = () => {
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
};

beforeAll(async () => {
  relayServer = createServer(app);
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
    loadClient: async () => ({ start: () => relay, enroll: async () => {}, googleEnroll: async () => ({ ok: true }), peer: () => "203.0.113.7" }),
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
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Math.max(clock, Date.now()) + 60_000;
  setTestTime(clock);
  close();
  removeTestData(DATA_DIR);
  relayHost = HOST;
  reached.length = 0;
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  configureRoomDoor({ store, hostName: () => "Edward" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  relayServer.closeAllConnections();
  close();
});

describe("the owner on another PC", () => {
  const otherPc = (roomId: string, pc: string) => {
    const device = pcOf(pc);
    const code = ownerRoomCode(roomId, device);
    const seat = joinRoom(code.id, code.secret, [], { name: "Edward", device });
    if (!seat.ok) throw new Error(seat.error);
    return seat;
  };

  async function studio(working = false) {
    const broadcast = vi.fn();
    const routes = createGroupRoutes({
      store, broadcast, lastReply: new Map(), userName: () => "Edward", groupIsWorking: () => working,
      checkedGroupResponder: (value: { kind: string }) => value?.kind === "mentions" ? value : null,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    configureRoomDoor({ store, hostName: () => "Edward", ownerEdit: routes.ownerEdit });
    const group = peopleRoom("Studio");
    const { roomId } = group.hosted;
    const own = otherPc(roomId, "Laptop");
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    expect((await remove(roomId, joon.personId)).body.barred).toBe(true);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const file = await saveRoomStream(Readable.from([png]), png.length, roomId, { owner: own.person.id, name: "studio.png", uploadId: "u".repeat(24) });
    const edit = (body: unknown, key = own.key, id = roomId) => call(`/room/v1/rooms/${id}/owner`, { relay: true, method: "POST", key, body });
    const actions = {
      name: { name: "Garden" }, picture: { picture: file.id }, bulletin: { bulletin: "Use Korean" },
      defaultResponder: { defaultResponder: { kind: "mentions" } }, letBack: { letBack: joon.personId },
      guestLinks: { guestLinks: { personId: mina.personId, on: true } }, deleteFile: { deleteFile: file.id }, deleteGroup: { deleteGroup: true },
    };
    return { group, roomId, own, mina, joon, file, edit, actions, broadcast };
  }

  it.each(["name", "picture", "bulletin", "defaultResponder", "letBack", "guestLinks", "deleteFile", "deleteGroup"] as const)("accepts the owner's %s and changes the group here", async (action) => {
    const { group, roomId, mina, file, actions, edit, broadcast } = await studio();
    expect(await edit(actions[action])).toEqual({ status: 200, body: { ok: true } });
    if (action === "deleteGroup") expect(store.group(group.id)).toBeFalsy();
    else if (action === "deleteFile") {
      expect(roomFile(roomId, file.id)).toBeNull();
      expect(broadcast).toHaveBeenCalledWith({ kind: "room.files", roomId });
    } else if (action === "letBack") expect(hostedRoomView(group.hosted)).not.toHaveProperty("removed");
    else if (action === "guestLinks") expect(roomPeople(roomId)).toMatchObject([{ id: mina.personId, guestLinks: true }]);
    else expect(store.group(group.id)).toMatchObject(actions[action]);
  });

  it.each(["teammate", "link manager", "guest", "removed owner PC"] as const)("refuses all eight requests by a %s", async (who) => {
    const { group, roomId, mina, own, file, actions, edit } = await studio();
    let key = mina.key;
    if (who === "link manager") {
      expect((await call(`/api/rooms/${roomId}/people/${mina.personId}/guest-link`, { method: "POST", body: { on: true } })).status).toBe(200);
    } else if (who === "guest") {
      expect((await call(`/api/rooms/${roomId}/guest-link`, { method: "POST" })).status).toBe(200);
      key = addVisitor(roomId, "Sol").key;
    } else if (who === "removed owner PC") {
      expect(removeGuest(roomId, own.person.id)).toMatchObject({ ids: [] });
      key = own.key;
    }
    for (const [name, action] of Object.entries(actions)) {
      expect.soft((await edit(action, key)).status, name).toBe(who === "guest" || who === "removed owner PC" ? 401 : 403);
    }
    expect(store.group(group.id)).toMatchObject({ name: "Studio", bulletin: "" });
    expect(roomFile(roomId, file.id)).toEqual(file);
    expect(hostedRoomView(group.hosted)).toMatchObject({ removed: [{ name: "Joon" }] });
  });

  it("keeps the host's checks and takes exactly one allowed change in this group", async () => {
    const { group, edit, actions, own } = await studio(true);
    for (const change of [{ name: " " }, { name: "x".repeat(101) }, { name: "New", cwd: "/" }, { memberIds: [] }, { picture: "bad" }, { defaultResponder: { kind: "member", botId: "none" } }, { deleteGroup: false }, {}]) {
      expect((await edit(change)).status).toBe(400);
    }
    expect((await edit(actions.name, own.key, peopleRoom().hosted.roomId)).status).toBe(404);
    expect((await edit(actions.bulletin)).status).toBe(409);
    expect((await edit(actions.deleteGroup)).status).toBe(409);
    expect(store.group(group.id)?.name).toBe("Studio");
  });

  it("lists the files that can be deleted only for the owner and shows another removal before letting them back in", async () => {
    const { roomId, file, mina, own, edit } = await studio();
    expect((await edit({ files: true }, mina.key)).status).toBe(403);
    expect((await edit({ files: true })).body.files).toMatchObject([file]);
    const stream = await openStream(roomId, own.key);
    expect((await call(`/room/v1/rooms/${roomId}/people/${mina.personId}/remove`, { method: "POST", key: own.key, relay: true, body: {} })).status).toBe(200);
    await stream.until((frames) => frames.some((frame) => frame.kind === "state" && frame.state.removed?.some((p) => p.id === mina.personId)));
    expect((await edit({ letBack: mina.personId })).status).toBe(200);
    expect((await joinAs((await invite(roomId)).body.code, "Mina", pcOf("Mina"))).status).toBe(200);
  });

  it("shows both owners and a teammate the same last edit and file deletion, then ends all three streams", async () => {
    const { group, roomId, own, mina, file, actions, edit } = await studio();
    const work = otherPc(roomId, "Work");
    const streams = await Promise.all([own, work, mina].map(({ key }) => openStream(roomId, key)));
    const states = (frames: DoorFrame[]) => frames.flatMap((frame) => frame.kind === "state" ? [frame.state] : []);
    for (const [index, stream] of streams.entries()) {
      const first = states(await stream.until((frames) => states(frames).length > 0))[0]!;
      if (index === 2) expect(first.removed).toBeUndefined();
      else expect(first.removed).toMatchObject([{ name: "Joon" }]);
    }
    expect((await edit(actions.letBack)).status).toBe(200);
    for (const stream of streams.slice(0, 2)) await stream.until((frames) => states(frames).at(-1)?.removed?.length === 0);
    const edits = await Promise.all([edit(actions.name), edit({ name: "Park" }, work.key)]);
    expect(edits.map((reply) => reply.status)).toEqual([200, 200]);
    expect((await edit(actions.guestLinks)).status).toBe(200);
    expect((await edit(actions.picture)).status).toBe(200);
    expect((await edit(actions.bulletin)).status).toBe(200);
    expect((await edit(actions.defaultResponder)).status).toBe(200);
    expect((await edit(actions.deleteFile)).status).toBe(200);
    for (const stream of streams) {
      const frames = await stream.until((frames) => frames.some((frame) => frame.kind === "deleted" && frame.ids.includes(file.id)));
      const changes = states(frames);
      expect(changes.some((state) => state.picture === file.id)).toBe(true);
      expect(changes.at(-1)?.picture).toBeUndefined();
      expect(changes.at(-1)).toMatchObject({ roomName: store.group(group.id)?.name, instructions: "Use Korean", answers: { kind: "mentions" }, people: [{ guestLinks: true }] });
      expect(changes.every((state, i) => !i || state.version > changes[i - 1]!.version)).toBe(true);
    }
    expect(await edit(actions.deleteGroup)).toEqual({ status: 200, body: { ok: true } });
    for (const stream of streams) await stream.until((frames) => frames.some((frame) => frame.kind === "ended"));
  });
});

describe("who manages the guest link", () => {
  it("lets one member make, read and end it only while the host allows it", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    const grant = (on: boolean, authorization?: string) => call(`/api/rooms/${roomId}/people/${mina.personId}/guest-link`, { method: "POST", body: { on }, authorization });
    const manage = (action: string, key = mina.key, visitors = true) =>
      call(`/room/v1/rooms/${roomId}/guest-link`, { relay: true, method: "POST", key, body: { action }, visitors });
    expect((await grant(true, BOT)).status).toBe(403);
    expect((await manage("make")).status).toBe(403);
    expect((await grant(true)).status).toBe(200);
    expect(roomPeople(roomId)).toMatchObject([{ guestLinks: true, works: false }, { works: false }]);
    expect((await manage("make", mina.key, false)).status).toBe(403);
    expect((await manage("make", joon.key)).status).toBe(403);
    expect(visitorsSince(roomId)).toBeUndefined();
    const made = await manage("make");
    expect(made).toMatchObject({ status: 200, body: { on: true, url: expect.stringContaining(`${ORIGIN}/guest#`) } });
    const { key } = addVisitor(roomId, "Sol");
    expect((await manage("read", key)).status).toBe(401);
    expect((await manage("read")).body.url).toBe(made.body.url);
    expect((await grant(false)).status).toBe(200);
    for (const action of ["read", "make", "end"]) expect((await manage(action)).status).toBe(403);
    expect(visitorsSince(roomId)).toBeDefined();
    await grant(true);
    expect(await manage("end")).toEqual({ status: 200, body: { on: false, guests: [] } });
    expect(visitorsSince(roomId)).toBeUndefined();
  });

  it("lets the owner's other PC make, read and end it and put a guest out, and a member never that", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const mina = await joined(group, "Mina");
    const seat = ownerRoomCode(roomId, pcOf("Other"));
    const own = joinRoom(seat.id, seat.secret, [], { name: "Edward", device: pcOf("Other") });
    if (!own.ok) throw new Error(own.error);
    const manage = (body: object, key = own.key, visitors = true) => call(`/room/v1/rooms/${roomId}/guest-link`, { relay: true, method: "POST", key, body, visitors });
    const made = await manage({ action: "make" });
    expect(made).toMatchObject({ status: 200, body: { on: true, url: expect.stringContaining(`${ORIGIN}/guest#`) } });
    expect((await manage({ action: "read" })).body.url).toBe(made.body.url);
    expect((await manage({ action: "read" }, own.key, false)).status).toBe(403);

    const { visitor, key } = addVisitor(roomId, "Sol");
    const { visitor: stays } = addVisitor(roomId, "Kim");
    const out = { action: "remove", guest: visitor.id };
    expect((await manage(out, mina.key)).status).toBe(403);
    expect((await call(`/api/rooms/${roomId}/people/${mina.personId}/guest-link`, { method: "POST", body: { on: true } })).status).toBe(200);
    expect((await manage(out, mina.key)).status).toBe(403);
    expect((await manage(out, key)).status).toBe(401);
    expect((await manage({ action: "remove" })).status).toBe(404);
    expect((await manage({ action: "read" })).body.guests).toHaveLength(2);
    expect(await manage(out)).toMatchObject({ status: 200, body: { on: true, open: false, guests: [{ id: stays.id }] } });
    expect(await manage({ action: "end" })).toEqual({ status: 200, body: { on: false, guests: [] } });

    const told = async (key: string) => {
      const stream = await openStream(roomId, key);
      const [state] = (await stream.until((frames) => frames.some((frame) => frame.kind === "state"))).flatMap((frame) => frame.kind === "state" ? [frame.state] : []);
      return state!.me;
    };
    expect(await told(own.key)).toMatchObject({ host: true, guestLinks: true });
    expect(await told(mina.key)).toEqual({ id: mina.personId, name: "Mina" });
  });

  it.each(["member", "host", "replacement"])("removes only guests invited by the removed member with a %s link", async (madeBy) => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const { personId, key } = await joined(group, "Mina");
    const path = `/api/rooms/${roomId}/guest-link`;
    await call(`/api/rooms/${roomId}/people/${personId}/guest-link`, { method: "POST", body: { on: true } });
    if (madeBy === "host") await call(path, { method: "POST" });
    const made = await call(`/room/v1/rooms/${roomId}/guest-link`, { relay: true, method: "POST", key, body: { action: "make" }, visitors: true });
    expect(made.status).toBe(200);
    const first = addVisitor(roomId, "Sol");
    if (madeBy === "replacement") {
      const other = addVisitor(roomId, "Joon");
      await call(`${path}/${other.visitor.id}`, { method: "DELETE" });
      await call(path, { method: "POST" });
    }
    const next = addVisitor(roomId, "Pat");
    expect((await remove(roomId, personId)).status).toBe(200);
    expect((await call(path)).body.on).toBe(madeBy !== "member");
    expect(Boolean(visitorByKey(first.key))).toBe(madeBy === "host");
    expect(Boolean(visitorByKey(next.key))).toBe(madeBy !== "member");
  });

  it("updates the member's open room without sending the link", async () => {
    const group = peopleRoom();
    const { roomId } = group.hosted;
    const { personId, key } = await joined(group, "Mina");
    const stream = await openStream(roomId, key);
    const states = (frames: DoorFrame[]) => frames.flatMap((frame) => frame.kind === "state" ? [frame.state] : []);
    await stream.until((frames) => states(frames).length > 0);
    const path = `/api/rooms/${roomId}/people/${personId}/guest-link`;
    for (const on of [true, false]) {
      expect((await call(path, { method: "POST", body: { on } })).status).toBe(200);
      const frames = await stream.until((frames) => states(frames).length === (on ? 2 : 3));
      expect(Boolean(states(frames).at(-1)!.people[0]!.guestLinks)).toBe(on);
      expect(JSON.stringify(frames)).not.toContain("/guest#");
    }
  });
});

describe("invite", () => {
  it("hands back one code that joins every teammate by their own name", async () => {
    const group = peopleRoom();
    const first = await invite(group.hosted.roomId);
    expect(first.status).toBe(200);
    expect(first.body.code).toMatch(CODE);
    expect((await invite(group.hosted.roomId)).body).toEqual({ code: first.body.code });
    expect(await joinAs(first.body.code, "Mina", pcOf("Mina"))).toMatchObject({ status: 200, body: { roomId: group.hosted.roomId, person: { name: "Mina" } } });
    expect(await joinAs(first.body.code, "Joon", pcOf("Joon"))).toMatchObject({ status: 200, body: { roomId: group.hosted.roomId, person: { name: "Joon" } } });
    expect(roomPeople(group.hosted.roomId).map((person) => person.name)).toEqual(["Mina", "Joon"]);
    expect(roomInvites(group.hosted.roomId)).toEqual([]);
  });

  it("is 409 while this PC has no relay host", async () => {
    const group = peopleRoom();
    relayHost = null;
    expect(await invite(group.hosted.roomId)).toEqual({ status: 409, body: { error: "phone access is off" } });
  });

  it("makes each joiner's own name fit the room, and needs their PC's id", async () => {
    const group = peopleRoom();
    const { body } = await invite(group.hosted.roomId);
    expect(await joinAs(body.code, "Mina")).toEqual({ status: 400, body: { error: "bad-code" } });
    const names: string[] = [];
    for (const name of ["Edward", "Mina", "mina", " a@b\n", "", "everyone"]) names.push((await joinAs(body.code, name, pcOf(`${names.length}`))).body.person?.name);
    expect(names).toEqual(["Edward 2", "Mina", "mina 2", "ab", "Guest", "everyone 2"]);
  });

  it("never logs the code", async () => {
    const group = peopleRoom();
    const lines: string[] = [];
    const keep = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    for (const name of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, name).mockImplementation(keep);
    for (const out of [process.stdout, process.stderr]) vi.spyOn(out, "write").mockImplementation(((chunk: unknown) => (keep(chunk), true)) as typeof out.write);
    const { body } = await invite(group.hosted.roomId);
    await joinAs(body.code, "Mina", pcOf("Mina"));
    vi.restoreAllMocks();
    const secret = String(body.code).split(".").at(-1)!;
    expect(secret).toMatch(/^wki_/);
    expect(lines.join("\n")).not.toContain(secret);
  });
});

describe("the older per-person switch", () => {
  const works = (roomId: string, personId: string, body: unknown, authorization = BOT) =>
    call(`/api/rooms/${roomId}/people/${personId}/works`, { method: "POST", body, authorization });

  it("starts a joiner off and lets only the host's PC flip it, one person at a time", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    expect(roomPeople(id).map((person) => person.works)).toEqual([false, false]);
    const emitted = vi.spyOn(store, "emit");
    expect(await works(id, mina.personId, { on: true })).toEqual({ status: 200, body: { ok: true } });
    expect(emitted).toHaveBeenLastCalledWith({ type: "group", groupId: group.id });
    expect(roomPeople(id).map((person) => [person.name, person.works])).toEqual([["Mina", true], ["Joon", false]]);
    expect((await call(`/api/rooms/${id}/people/${joon.personId}/works`, { method: "POST", relay: true, key: mina.key, body: { on: true } })).status).not.toBe(200);
    expect(await works(id, joon.personId, { on: "yes" })).toEqual({ status: 400, body: { error: "on must be true or false" } });
    expect(await works(id, "nobody", { on: true })).toEqual({ status: 404, body: { error: "not found" } });
    expect((await call(`/api/rooms/${id}/people/${mina.personId}/works`, { method: "DELETE", authorization: BOT })).status).toBe(404);
    expect(roomPeople(id).map((person) => person.works)).toEqual([true, false]);
    expect(await works(id, mina.personId, { on: false })).toEqual({ status: 200, body: { ok: true } });
    expect(roomPeople(id)[0]!.works).toBe(false);
  });

  it("keeps the switch on a rejoin from the same PC, and a stranger with the code starts off", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    await works(id, mina.personId, { on: true });
    const { body } = await invite(id);
    expect((await joinAs(body.code, "Mina", pcOf("Mina"))).body.person.id).toBe(mina.personId);
    expect((await joinAs(body.code, "Stranger", pcOf("Stranger"))).status).toBe(200);
    expect(roomPeople(id).map((person) => [person.name, person.works])).toEqual([["Mina", true], ["Stranger", false]]);
  });
});

describe("remove", () => {
  it("binds a pre-upgrade member's resumed stream to the same seat and removal ban", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const legacy = createInvite(id, "Mina", ["Edward"]);
    const mina = await joinAs(`wkr1:${HOST}:${legacy.invite.id}.${legacy.secret}`, "Mina");
    expect(mina.status).toBe(200);
    const stream = await openStream(id, mina.body.key, pcOf("Mina"));
    await stream.until((frames) => frames.length >= 1);
    closeInvitesDb();
    const { body } = await invite(id);
    const again = await joinAs(body.code, "Mina", pcOf("Mina"));
    expect(again.body.person).toEqual(mina.body.person);
    expect(roomPeople(id)).toHaveLength(1);
    await stream.closed;
    expect((await remove(id, mina.body.person.id)).status).toBe(200);
    const fresh = await invite(id);
    expect(await joinAs(fresh.body.code, "Mina", pcOf("Mina"))).toEqual({ status: 403, body: { error: "removed" } });
    expect((await joinAs(fresh.body.code, "Joon", pcOf("Joon"))).status).toBe(200);
  });

  it("never replaces an existing seat or removal ban when binding an authenticated guest", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const legacy = createInvite(id, "Joon", ["Edward"]);
    const joon = await joinAs(`wkr1:${HOST}:${legacy.invite.id}.${legacy.secret}`, "Joon");
    const { body } = await invite(id);
    const snapshot = () => call(`/room/v1/rooms/${id}/snapshot`, { relay: true, key: joon.body.key, device: pcOf("Mina") });
    expect((await snapshot()).status).toBe(200);
    expect((await joinAs(body.code, "Mina", pcOf("Mina"))).body.person.id).toBe(mina.personId);
    expect((await remove(id, mina.personId)).status).toBe(200);
    expect((await snapshot()).status).toBe(200);
    expect(await joinAs((await invite(id)).body.code, "Mina", pcOf("Mina"))).toEqual({ status: 403, body: { error: "removed" } });
  });

  it("does not bind a device without a live guest key", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const legacy = createInvite(id, "Mina", ["Edward"]);
    const mina = await joinAs(`wkr1:${HOST}:${legacy.invite.id}.${legacy.secret}`, "Mina");
    expect((await call(`/room/v1/rooms/${id}/snapshot`, { relay: true, key: "wkg_wrong", device: pcOf("Mina") })).status).toBe(401);
    const { body } = await invite(id);
    expect((await remove(id, mina.body.person.id)).status).toBe(200);
    expect((await joinAs(body.code, "Mina", pcOf("Mina"))).status).toBe(404);
  });

  it("retires the shared code when removing a member who joined before device tracking", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const legacy = createInvite(id, "Mina", ["Edward"]);
    const mina = await call("/room/v1/join", { method: "POST", relay: true, body: { code: `wkr1:${HOST}:${legacy.invite.id}.${legacy.secret}` } });
    expect(mina.status).toBe(200);
    const { body } = await invite(id);
    expect(await remove(id, mina.body.person.id)).toEqual({ status: 200, body: { ok: true, codeChanged: true } });
    expect(await joinAs(body.code, "Mina", pcOf("Mina"))).toEqual({ status: 404, body: { error: "no-invite" } });
    expect(roomPeople(id)).toEqual([]);
    expect((await call(`/room/v1/rooms/${id}/snapshot`, { relay: true, key: mina.body.key })).status).toBe(401);
    const fresh = await invite(id);
    expect(fresh.body.code).not.toBe(body.code);
    expect((await joinAs(fresh.body.code, "Joon", pcOf("Joon"))).status).toBe(200);
  });

  it("keeps a legacy invite join on the same seat when that PC uses the room code", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const legacy = createInvite(id, "Mina", ["Edward"]);
    const first = await joinAs(`wkr1:${HOST}:${legacy.invite.id}.${legacy.secret}`, "Mina", pcOf("Mina"));
    expect(first.status).toBe(200);
    const { body } = await invite(id);
    const again = await joinAs(body.code, "Mina", pcOf("Mina"));
    expect(again.body.person).toEqual(first.body.person);
    expect(roomPeople(id)).toHaveLength(1);
    expect((await call(`/room/v1/rooms/${id}/snapshot`, { relay: true, key: first.body.key })).status).toBe(401);
  });

  it("bars a legacy invite joiner's PC from the room code after Remove", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const legacy = createInvite(id, "Mina", ["Edward"]);
    const mina = await joinAs(`wkr1:${HOST}:${legacy.invite.id}.${legacy.secret}`, "Mina", pcOf("Mina"));
    expect(mina.status).toBe(200);
    expect((await remove(id, mina.body.person.id)).status).toBe(200);
    const { body } = await invite(id);
    expect(await joinAs(body.code, "Mina", pcOf("Mina"))).toEqual({ status: 403, body: { error: "removed" } });
  });

  it("ends old streams on rejoin and leaves room for the replacement stream", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    const streams = [await openStream(id, mina.key), await openStream(id, mina.key)];
    const other = await openStream(id, joon.key);
    await Promise.all([...streams, other].map((stream) => stream.until((frames) => frames.at(-1)?.kind === "steps")));
    const { body } = await invite(id);
    const again = await joinAs(body.code, "Mina", pcOf("Mina"));
    expect(again.body.person.id).toBe(mina.personId);
    expect((await call(`/room/v1/rooms/${id}/snapshot`, { relay: true, key: mina.key })).status).toBe(401);
    const replacement = await openStream(id, again.body.key);
    expect(replacement.status).toBe(200);
    expect((await replacement.until((frames) => frames.at(-1)?.kind === "steps")).map((frame) => frame.kind)).toEqual(["state", "links", "councils", "steps"]);
    for (const stream of streams) {
      expect((await stream.until((frames) => frames.at(-1)?.kind === "ended")).map((frame) => frame.kind)).toEqual(["state", "links", "councils", "steps", "ended"]);
      await stream.closed;
    }
    expect(other.frames.map((frame) => frame.kind)).toEqual(["state", "links", "councils", "steps"]);
  });

  it("does not bar a teammate who left when Remove returns 404", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    expect((await call(`/room/v1/rooms/${id}/leave`, { method: "POST", relay: true, key: mina.key, body: {} })).status).toBe(200);
    expect(await remove(id, mina.personId)).toEqual({ status: 404, body: { error: "not found" } });
    const { body } = await invite(id);
    expect((await joinAs(body.code, "Mina", pcOf("Mina"))).status).toBe(200);
  });

  it("ends the person's streams and key, then is 404", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const stream = await openStream(group.hosted.roomId, mina.key);
    await stream.until((frames) => frames.at(-1)?.kind === "steps");
    expect(await remove(group.hosted.roomId, mina.personId)).toEqual({ status: 200, body: { ok: true, codeChanged: true, barred: true } });
    expect((await stream.until((frames) => frames.at(-1)?.kind === "ended")).map((frame) => frame.kind)).toEqual(["state", "links", "councils", "steps", "ended"]);
    await stream.closed;
    expect(roomPeople(group.hosted.roomId)).toEqual([]);
    expect((await call(`/room/v1/rooms/${group.hosted.roomId}/snapshot`, { relay: true, key: mina.key })).status).toBe(401);
    expect(await remove(group.hosted.roomId, mina.personId)).toEqual({ status: 404, body: { error: "not found" } });
  });

  it("gives a removed person no linked file", async () => {
    configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const mina = await joined(group, "Mina");
    const joon = await joined(group, "Joon");
    const [minas, joons] = [await openStream(id, mina.key), await openStream(id, joon.key)];
    const { entry } = (await call(`/room/v1/rooms/${id}/send`, { method: "POST", relay: true, key: joon.key, body: { text: "[plan](C:/w/plan.md)" } })).body;
    await minas.until((frames) => frames.some((frame) => frame.kind === "entry"));
    expect((await remove(id, mina.personId)).status).toBe(200);
    const file = await saveRoomStream(Readable.from([Buffer.from("# Plan")]), 6, id, { owner: "host", name: "plan.md", uploadId: "u".repeat(24) });
    expect(linkRoomFiles(store, group, entry, { "C:/w/plan.md": file })).toBe(true);
    const linked = (frames: DoorFrame[]) => frames.flatMap((frame) => (frame.kind === "links" ? frame.lines : []));
    expect(linked(await joons.until((frames) => linked(frames).length > 0))).toEqual([{ id: entry.id, links: { "C:/w/plan.md": file } }]);
    await minas.closed;
    expect(linked(minas.frames)).toEqual([]);
    const get = async (key: string) => (await call(`/room/v1/rooms/${id}/files/${file.id}`, { relay: true, key })).status;
    expect([await get(joon.key), await get(mina.key), (await openStream(id, mina.key)).status]).toEqual([200, 401, 401]);
  });

  it("retires the code on Remove and keeps the removed PC out of the next one while others join", async () => {
    const group = peopleRoom();
    const { body } = await invite(group.hosted.roomId);
    const mina = await joinAs(body.code, "Mina", pcOf("Mina"));
    expect(mina.status).toBe(200);
    expect((await remove(group.hosted.roomId, mina.body.person.id)).status).toBe(200);
    expect(await joinAs(body.code, "Mina", "pc-new-device-0123456789")).toEqual({ status: 404, body: { error: "no-invite" } });
    const fresh = await invite(group.hosted.roomId);
    expect(await joinAs(fresh.body.code, "Mina", pcOf("Mina"))).toEqual({ status: 403, body: { error: "removed" } });
    expect((await joinAs(fresh.body.code, "Joon", pcOf("Joon"))).status).toBe(200);
    expect(roomPeople(group.hosted.roomId).map((person) => person.name)).toEqual(["Joon"]);
  });

  it("lists a removed teammate until the host lets them back in with the new code", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const old = await invite(id);
    const mina = await joinAs(old.body.code, "Mina", pcOf("Mina"));
    const emitted = vi.spyOn(store, "emit");
    expect(await remove(id, mina.body.person.id)).toEqual({ status: 200, body: { ok: true, codeChanged: true, barred: true } });
    const { body } = await invite(id);
    expect(emitted).toHaveBeenLastCalledWith({ type: "group", groupId: group.id });
    expect(hostedRoomView(group.hosted)).toMatchObject({ people: [], removed: [{ id: mina.body.person.id, name: "Mina" }] });
    expect(await joinAs(body.code, "Mina", pcOf("Mina"))).toEqual({ status: 403, body: { error: "removed" } });
    expect(await letBack(id, mina.body.person.id, BOT)).toEqual({ status: 200, body: { ok: true } });
    expect(hostedRoomView(group.hosted)).not.toHaveProperty("removed");
    expect(await letBack(id, mina.body.person.id)).toEqual({ status: 404, body: { error: "not found" } });
    expect(await joinAs(body.code, "Mina", pcOf("Mina"))).toMatchObject({ status: 200, body: { person: { name: "Mina" } } });
    expect(roomPeople(id).map((person) => person.name)).toEqual(["Mina"]);
  });

  it("lets a teammate who left come back, and never lists one PC twice", async () => {
    const group = peopleRoom();
    const id = group.hosted.roomId;
    const { body } = await invite(id);
    const first = await joinAs(body.code, "Mina", pcOf("Mina"));
    const again = await joinAs(body.code, "Mina", pcOf("Mina"));
    expect(again.body.person).toEqual(first.body.person);
    expect(roomPeople(id)).toHaveLength(1);
    expect((await call(`/room/v1/rooms/${id}/snapshot`, { relay: true, key: first.body.key })).status).toBe(401);
    expect((await call(`/room/v1/rooms/${id}/leave`, { method: "POST", relay: true, key: again.body.key, body: {} })).status).toBe(200);
    expect(roomPeople(id)).toEqual([]);
    expect((await joinAs(body.code, "Mina", pcOf("Mina"))).status).toBe(200);
    expect(roomPeople(id).map((person) => person.name)).toEqual(["Mina"]);
  });
});

describe("who reaches them", () => {
  it("is 404 with team rooms off, for other rooms and other methods", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    const loose = createRoom("Loose");
    const id = group.hosted.roomId;
    const misses: Array<[string, string]> = [
      ["GET", `/api/rooms/${id}/invites`], ["DELETE", `/api/rooms/${id}/invites`], ["POST", `/api/rooms/${id}/people/${mina.personId}`],
      ["GET", `/api/rooms/${id}/people/${mina.personId}`], ["POST", `/api/rooms/${loose.id}/invites`], ["POST", "/api/rooms/nope/invites"],
      ["DELETE", `/api/rooms/${id}/people/${mina.personId}/back`], ["POST", `/api/rooms/${id}/people/${mina.personId}/back`],
    ];
    for (const [method, path] of misses) expect([method, path, (await call(path, { method, body: { name: "Joon" } })).status]).toEqual([method, path, 404]);
    expect(roomInvites(id)).toEqual([]);
    expect(roomInvites(loose.id)).toEqual([]);
    expect(roomPeople(id).map((person) => person.name)).toEqual(["Mina"]);
  });

  it("hands a hosted group with bots its code too", async () => {
    const botRoom = store.createGroup("Bots", [], false, undefined, undefined, { roomId: createRoom("Bots").id }) as HostedGroup;
    expect((await call(`/api/rooms/${botRoom.hosted.roomId}/invites`, { method: "POST" })).body.code).toMatch(CODE);
  });

  it("lets the user's own bot invite and remove like the host", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    expect(await invite(group.hosted.roomId, BOT)).toMatchObject({ status: 200, body: { code: expect.stringMatching(CODE) } });
    expect(await remove(group.hosted.roomId, mina.personId, BOT)).toMatchObject({ status: 200, body: { ok: true } });
    expect(roomPeople(group.hosted.roomId)).toEqual([]);
  });

  it("says a question still waits when the bot list did not load, on the host's PC and the owner's other one", async () => {
    const { id: botId } = store.createBot();
    const roomId = createRoom("Team").id;
    store.createGroup("Team", [botId], false, undefined, undefined, { roomId });
    configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn() } as unknown as RoomAskDeps);
    const mina = addPerson(roomId, "Mina", []);
    const entry = appendRoomEntry(roomId, { author: { kind: "person", ...mina }, text: "@Wink when is lunch?" });
    const ask = createAsk({ roomId, threadId: "t", botId, asker: { kind: "person", id: mina.id }, entryId: entry.id, clean: true });
    const seat = ownerRoomCode(roomId, pcOf("Other"));
    const owner = joinRoom(seat.id, seat.secret, [], { name: "Edward", device: pcOf("Other") });
    if (!owner.ok) throw new Error(owner.error);
    const both = async (answer: string) => [
      await call(`/api/rooms/${roomId}/owner-asks/${ask.id}`, { method: "POST", body: { answer } }),
      await call(`/room/v1/rooms/${roomId}/owner-asks/${ask.id}`, { method: "POST", relay: true, key: owner.key, body: { answer } }),
    ];
    const unloaded = vi.spyOn(store, "bot").mockReturnValue(null);
    const waits = { status: 503, body: { error: "unavailable" } };
    for (const answer of ["allow", "share"]) expect(await both(answer)).toEqual([waits, waits]);
    expect(askById(ask.id)?.state).toBe("held");
    unloaded.mockRestore();
    expect(await both("allow")).toEqual([{ status: 200, body: { ok: true } }, { status: 200, body: { ok: false } }]);
  });

  it("refuses guest keys without a phone session through the relay", async () => {
    const group = peopleRoom();
    const mina = await joined(group, "Mina");
    reached.length = 0;
    const id = group.hosted.roomId;
    for (const [method, path] of [["POST", `/api/rooms/${id}/invites`], ["DELETE", `/api/rooms/${id}/people/${mina.personId}`]] as const) {
      expect(relayVerdict({ method, url: path, rawHeaders: ["host", HOST, "origin", ORIGIN] }, HOST)).toEqual({ kind: "app" });
      expect((await call(path, { method, relay: true, body: { name: "Joon" }, key: mina.key })).status).toBe(401);
    }
    expect(reached).toEqual([]);
    expect(roomInvites(id)).toEqual([]);
    expect(roomPeople(id).map((person) => person.name)).toEqual(["Mina"]);
  });
});

describe("wiring", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8").replace(/\r\n/g, "\n");

  it("index.ts mounts the people routes before the room file routes, bots included", () => {
    const people = index.indexOf("await peopleRoute(req, res, method, path, {");
    expect(people).toBeGreaterThan(0);
    expect(people).toBeLessThan(index.indexOf("await hostFileRoute("));
    const line = index.slice(people, index.indexOf("\n", people));
    expect(line).not.toContain("botCaller");
    expect(line).toContain("relayHost: () => phoneAccess.presenceHost()");
  });
});
