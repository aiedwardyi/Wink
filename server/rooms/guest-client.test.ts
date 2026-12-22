import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { botChain } from "../../shared/bot-chain.ts";
import { DATA_DIR } from "../config.ts";
import * as transport from "../phone-relay/https.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { GuestClient, movedHosts, roomCodeHost, uploadDeadline, type GuestClientDeps } from "./guest-client.ts";
import * as joinedFiles from "./joined-files.ts";
import { addJoinedEntries, closeJoinedDb, endJoined, joinedEntries, joinedKey, joinedRoom, removeJoined, saveJoined, saveMyRoomBot, seatTaken, setJoinedSentName, setJoinedState, type JoinedEntry } from "./joined.ts";
import { joinedRoute } from "./joined-routes.ts";
import { closeRoomsDb } from "./db.ts";
import { roomPhotoRoute } from "./photos.ts";
import { portraitVersion } from "./portrait.ts";
import { removeTestData } from "../testing/test-home.ts";

const BASE = "wink.test";
const HOST = `abcdefghijklmnop.${BASE}`;
const MOVED = "abcdefghijklmnop.app.test";
const SECRET = `wki_${"s".repeat(43)}`;
const KEY = `wkg_${"k".repeat(43)}`;
const CODE = `wkr1:${HOST}:inv1.${SECRET}`;
const PC = "pc-mina-0123456789abcdef";
const STATE = { version: 1, roomName: "Team", instructions: "", host: "Edward", me: { id: "p1", name: "Mina" }, people: [{ id: "p1", name: "Mina" }], bots: [], myAsks: [] };

let server: Server;
let tls: { key: string; cert: string; ca: string };
let moved: SecureContext;
let https: GuestClientDeps["https"];
let seen: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: string }> = [];
let route: (req: IncomingMessage, res: ServerResponse, body: string) => void;
let client: GuestClient | null = null;

beforeAll(async () => {
  const ca = await TestCa.create();
  const { keyPem, certPem } = await ca.issue(HOST);
  tls = { key: keyPem, cert: certPem, ca: ca.certPem };
  moved = createSecureContext(await ca.issue(MOVED).then(({ keyPem, certPem }) => ({ key: keyPem, cert: certPem })));
});

// A server per test: a stopped client's request still in flight meets a closed port, not the next test's `seen`.
beforeEach(async () => {
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  server = createServer({ key: tls.key, cert: tls.cert, SNICallback: (name, cb) => cb(null, name === MOVED ? moved : undefined) }, (req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      route(req, res, body);
    });
  });
  https = { ca: tls.ca, lookup: loopbackLookup, port: await listenLocal(server) };
});

afterEach(async () => {
  client?.stop();
  client = null;
  seen = [];
  server.closeAllConnections();
  closeJoinedDb();
  await new Promise((resolve) => server.close(resolve));
});

const reply = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** Join, snapshot and a stream that sends state once and then stays silent. */
function quietDoor(req: IncomingMessage, res: ServerResponse) {
  if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: { id: "p1", name: "Mina" }, key: KEY });
  if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 0, entries: [], state: STATE });
  if (req.url?.includes("/stream")) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ kind: "state", state: STATE })}\n\n`);
    return;
  }
  reply(res, 404, { error: "not found" });
}

const guest = (deps: Partial<GuestClientDeps> = {}) => (client = new GuestClient({ bases: () => [BASE], joiner: () => ({ name: "Mina Park", device: PC }), https, ...deps }));

const until = async (test: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

describe("room codes", () => {
  it("returns all unread teammate lines and the last entry in list and detail", () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    const lines: JoinedEntry[] = Array.from({ length: 203 }, (_, index) => ({
      seq: index + 1, id: `e${index}`, at: index + 1, text: `line ${index}`,
      author: { kind: "host", id: "host", name: "Edward" },
    }));
    lines.push({ seq: 204, id: "mine", at: 204, text: "Thanks", author: { kind: "person", ...STATE.me } });
    addJoinedEntries("r1", lines, 204);
    const c = guest();
    expect(c.rooms()[0]).toMatchObject({ unread: 203, lastEntry: lines.at(-1) });
    expect(c.room("r1")).toMatchObject({ unread: 203, lastEntry: lines.at(-1) });
    expect(c.room("r1")?.entries).toHaveLength(200);
  });

  it("answers with the newest page, and with every line since one a reader has open", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    addJoinedEntries("r1", Array.from({ length: 450 }, (_, index): JoinedEntry => ({ seq: index + 101, id: `e${index}`, at: 1, text: "Hi", author: { kind: "host", id: "host", name: "Edward" } })), 550);
    const c = guest();
    vi.spyOn(c, "start").mockImplementation(() => {});
    const seqs = async (query: string) => {
      // SAFETY: the room was saved above, so this route answers with it.
      const { room } = (await joinedRoute("GET", "/api/joined/rooms/r1", c, async () => ({}), new URLSearchParams(query)))!.body as { room: { entries: JoinedEntry[] } };
      return [room.entries[0]!.seq, room.entries.at(-1)!.seq, room.entries.length];
    };
    expect(await seqs("")).toEqual([351, 550, 200]);
    expect(await seqs("from=140")).toEqual([140, 550, 411]);
    expect(await seqs("limit=400&from=140")).toEqual([140, 550, 411]);
    // An older page asks for more than the reader has open.
    expect(await seqs("limit=420&from=140")).toEqual([131, 550, 420]);
    // A room that started over holds nothing that old, or nothing that new.
    expect(await seqs("from=3")).toEqual([101, 550, 450]);
    expect(await seqs("from=9000")).toEqual([351, 550, 200]);
    for (const from of ["x", "-Infinity", "1e999", "140.5"]) expect((await seqs(`from=${from}`))[1]).toBe(550);
  });

  it("clears only observed entries through the local read route and broadcasts", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    const line = (seq: number): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, text: "Hi", author: { kind: "host", id: "host", name: "Edward" } });
    addJoinedEntries("r1", [line(1), line(2), line(3)], 3);
    const changed = vi.fn();
    const c = guest({ onChange: changed });
    vi.spyOn(c, "start").mockImplementation(() => {});
    const read = (seq: unknown) => joinedRoute("POST", "/api/joined/rooms/r1/read", c, async () => ({ seq }));
    expect((await read(2))?.status).toBe(200);
    expect(c.room("r1")).toMatchObject({ unread: 1 });
    expect(changed).toHaveBeenCalledWith("r1");
    await read(1);
    expect(c.room("r1")).toMatchObject({ unread: 1 });
    await read(3);
    closeJoinedDb();
    expect(guest().rooms()[0]).toMatchObject({ unread: 0 });
    expect((await read("3"))?.status).toBe(400);
    expect((await read(0))?.status).toBe(400);
    expect((await read(999))?.status).toBe(400);
    expect((await joinedRoute("POST", "/api/joined/rooms/missing/read", c, async () => ({ seq: 0 })))?.status).toBe(404);
  });

  it("flips Can make bots work through the local route and shows it on the room", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    const changed = vi.fn();
    const c = guest({ onChange: changed });
    vi.spyOn(c, "start").mockImplementation(() => {});
    const works = (person: string, on: unknown, method = "POST") => joinedRoute(method, `/api/joined/rooms/r1/people/${person}/works`, c, async () => ({ on }));
    expect(c.room("r1")?.works).toEqual([]);
    expect(await works("host", true)).toEqual({ status: 200, body: { works: true } });
    expect(c.room("r1")?.works).toEqual(["host"]);
    expect(changed).toHaveBeenCalledWith("r1");
    expect((await works("host", "yes"))?.status).toBe(400);
    expect((await works(STATE.me.id, true))?.status).toBe(404);
    expect((await works("host", false, "GET"))?.status).toBe(404);
  });

  it("hands the owner's Stop to this PC's own room turns", async () => {
    const stop = vi.fn(async () => {});
    const c = guest();
    vi.spyOn(c, "start").mockImplementation(() => {});
    expect(await joinedRoute("POST", "/api/joined/rooms/r1/stop", c, async () => ({}), undefined, undefined, stop)).toEqual({ status: 200, body: { ok: true } });
    expect(stop).toHaveBeenCalledWith("r1");
    expect((await joinedRoute("GET", "/api/joined/rooms/r1/stop", c, async () => ({}), undefined, undefined, stop))?.status).toBe(404);
  });

  it("keeps delayed teammate lines unread when an own-send reply leads the stream", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    const line = (seq: number): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, text: "Hi", author: { kind: "host", id: "host", name: "Edward" } });
    addJoinedEntries("r1", [line(1)], 1);
    addJoinedEntries("r1", [{ ...line(3), author: { kind: "person", ...STATE.me } }]);
    const c = guest();
    vi.spyOn(c, "start").mockImplementation(() => {});
    const read = () => joinedRoute("POST", "/api/joined/rooms/r1/read", c, async () => ({ seq: 3 }));
    expect((await read())?.status).toBe(200);
    expect(c.room("r1")?.unread).toBe(0);
    addJoinedEntries("r1", [line(2)], 2);
    closeJoinedDb();
    expect(c.room("r1")?.unread).toBe(1);
    await read();
    expect(c.room("r1")?.unread).toBe(0);
    addJoinedEntries("r1", [line(3)], 3);
    expect(c.room("r1")?.unread).toBe(0);
  });

  it("takes only a strict code whose host is a label under an allowed base", () => {
    expect(roomCodeHost(CODE, [BASE])).toBe(HOST);
    expect(roomCodeHost(CODE, [null, "other.test", BASE])).toBe(HOST);
    expect(roomCodeHost(CODE.toUpperCase(), [BASE])).toBeNull();
    const refused = [
      `wkr1:${BASE}:inv1.${SECRET}`,
      `wkr1:relay.${BASE}:inv1.${SECRET}`,
      `wkr1:x.${HOST}:inv1.${SECRET}`,
      `wkr1:abcdefghijklmnopwink.test:inv1.${SECRET}`,
      `wkr1:abcdefghijklmnop.evilwink.test:inv1.${SECRET}`,
      `wkr1:abcdefghijklmnop.wink.test.evil.example:inv1.${SECRET}`,
      `wkr1:abcdefghijklmnop.wink.test.:inv1.${SECRET}`,
      `wkr1:abcdefghijklmno1.wink.test:inv1.${SECRET}`,
      `wkr1:${HOST}:443:inv1.${SECRET}`,
      `wkr1:${HOST}:inv1.${SECRET}x`,
      `wkr1:${HOST}:inv1.wki_short`,
      `wkr1:${HOST}:in.v1.${SECRET}`,
      `wkr2:${HOST}:inv1.${SECRET}`,
      ` ${CODE}`,
    ];
    for (const code of refused) expect([code, roomCodeHost(code, [BASE])]).toEqual([code, null]);
    expect(roomCodeHost(CODE, [])).toBeNull();
    expect(roomCodeHost(CODE, ["evil.example"])).toBeNull();
  });

  it("follows a moved host only to its own label under the current bases", () => {
    expect(movedHosts("abcdefghijklmnop.old.test", [null, BASE, BASE.toUpperCase(), "old.test"])).toEqual([HOST]);
    expect(movedHosts(HOST, [null, BASE])).toEqual([]);
    expect(movedHosts(`x.${HOST}`, ["app.test"])).toEqual([]);
  });

  it("refuses a bad code without any request", async () => {
    route = quietDoor;
    const result = await guest({ bases: () => ["evil.example"] }).join(CODE);
    expect(result).toEqual({ ok: false, status: 400, error: "bad-code" });
    expect(seen).toEqual([]);
  });
});

describe("join", () => {
  it("refuses an ordinary join while local removal awaits its files", async () => {
    route = (req, res) => req.url?.endsWith("/leave") ? reply(res, 200, {}) : quietDoor(req, res);
    const c = guest();
    c.start();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => c.rooms()[0]?.link === "live");
    expect((await c.leave("r1")).ok).toBe(true);
    let release!: () => void;
    const files = vi.spyOn(joinedFiles, "removeJoinedFiles").mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const removing = c.remove("r1");
    let result;
    try {
      result = await c.join(CODE);
      if (result.ok) await until(() => c.rooms()[0]?.link === "live");
    } finally {
      release();
      await removing;
      files.mockRestore();
    }
    expect(result).toEqual({ ok: false, status: 409, error: "room is busy" });
    expect(joinedRoom("r1")).toBeNull();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => c.rooms()[0]?.link === "live");
  });

  it("refuses local removal while an ordinary join awaits the door", async () => {
    route = (req, res) => req.url?.endsWith("/leave") ? reply(res, 200, {}) : quietDoor(req, res);
    const c = guest();
    c.start();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => c.rooms()[0]?.link === "live");
    expect((await c.leave("r1")).ok).toBe(true);
    let release: (() => void) | undefined;
    route = (req, res) => {
      if (req.url === "/room/v1/join") release = () => quietDoor(req, res);
      else quietDoor(req, res);
    };
    const joining = c.join(CODE);
    await until(() => Boolean(release));
    let result;
    try {
      result = await c.remove("r1");
    } finally {
      release!();
      await joining;
      await until(() => c.rooms()[0]?.link === "live");
    }
    expect(result).toEqual({ ok: false, status: 409, error: "room is busy" });
    await until(() => c.rooms()[0]?.link === "live");
  });

  it("joins one at a time, so the key kept is the last one the door gave this PC", async () => {
    const issued: string[] = [];
    route = (req, res) => {
      if (req.url !== "/room/v1/join") return quietDoor(req, res);
      // the door reuses the seat and replaces the key; the first reply is the slow one
      const key = `wkg_${String(issued.length + 1).repeat(43)}`;
      issued.push(key);
      const answer = () => reply(res, 200, { roomId: "r1", person: { id: "p1", name: "Mina" }, key });
      if (issued.length === 1) setTimeout(answer, 200);
      else answer();
    };
    const c = guest();
    const results = await Promise.all([c.join(CODE), c.join(CODE)]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(issued).toHaveLength(2);
    expect(joinedKey("r1")?.key).toBe(issued.at(-1));
  });

  it("seats sync's join only where this PC has no seat and never left one by hand", async () => {
    route = quietDoor;
    const c = guest();
    const together = await Promise.all([c.join(CODE), c.seat(CODE, "r1")]);
    expect(together[1]).toEqual({ ok: false, status: 409, error: "seated" });
    expect(seen.filter((request) => request.url === "/room/v1/join")).toHaveLength(1);
    expect(endJoined("r1", "left")).toBe(true);
    expect(removeJoined("r1")).toBe(true);
    expect(await c.seat(CODE, "r1")).toEqual({ ok: false, status: 409, error: "seated" });
    expect(seen.filter((request) => request.url === "/room/v1/join")).toHaveLength(1);
    // a join by hand is the user's own choice again, and clears the leave
    expect((await c.join(CODE)).ok).toBe(true);
    expect(seatTaken("r1")).toBe(true);
    expect(endJoined("r1", "removed")).toBe(true);
    expect(removeJoined("r1")).toBe(true);
    expect(seatTaken("r1")).toBe(false);
    expect((await c.seat(CODE, "r1")).ok).toBe(true);
    expect(JSON.parse(seen.filter((request) => request.url === "/room/v1/join").at(-1)!.body)).toMatchObject({ code: CODE, roomId: "r1" });
  });

  it("is one call with the pasted code: the door gets the code and this PC's own name, nothing typed", async () => {
    route = quietDoor;
    const result = await guest().join(`  ${CODE}\n`);
    expect(result).toMatchObject({ ok: true, value: { roomId: "r1", status: "joined", me: { id: "p1", name: "Mina" } } });
    expect(seen[0]).toMatchObject({ method: "POST", url: "/room/v1/join", headers: { host: HOST, origin: `https://${HOST}` } });
    expect(JSON.parse(seen[0]!.body)).toEqual({ code: CODE, name: "Mina Park", device: PC });
    expect(seen[0]!.headers.authorization).toBeUndefined();
    await until(() => seen.some((row) => row.url.includes("/stream")));
    expect(seen.map((row) => row.url)).toEqual(["/room/v1/join", "/room/v1/rooms/r1/snapshot?with=bots", "/room/v1/rooms/r1/stream?after=0&with=bots&deleted=0"]);
    expect(seen[1]!.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    expect(seen.every((row) => row.headers.cookie === undefined)).toBe(true);
  });

  it("never joins this PC's own room: it names the hosted group and sends nothing", async () => {
    route = quietDoor;
    const own = vi.fn((code: string) => (code.trim() === CODE ? "g-host" : null));
    expect(await guest({ ownRoom: own }).join(`  ${CODE}
`)).toEqual({ ok: false, status: 409, error: "own-room", groupId: "g-host" });
    expect(await joinedRoute("POST", "/api/joined/join", client!, async () => ({ code: CODE }))).toEqual({ status: 409, body: { error: "own-room", groupId: "g-host" } });
    expect(seen).toEqual([]);
    expect(joinedRoom("r1")).toBeNull();
  });

  it("follows no redirect and stores nothing on a refusal", async () => {
    route = (_req, res) => {
      res.writeHead(307, { location: `https://${HOST}/room/v1/join2` });
      res.end();
    };
    expect(await guest().join(CODE)).toEqual({ ok: false, status: 503, error: "unavailable" });
    expect(seen.map((row) => row.url)).toEqual(["/room/v1/join"]);
    route = (_req, res) => reply(res, 401, { error: "wrong-secret" });
    expect(await guest().join(CODE)).toEqual({ ok: false, status: 401, error: "wrong-secret" });
    expect(joinedRoom("r1")).toBeNull();
  });

  it("ignores a cookie the host sets", async () => {
    route = (req, res) => {
      if (req.url === "/room/v1/join") res.setHeader("set-cookie", "__Host-wink_phone=owner; Secure; Path=/");
      quietDoor(req, res);
    };
    await guest().join(CODE);
    await until(() => seen.some((row) => row.url.includes("/stream")));
    expect(seen.every((row) => row.headers.cookie === undefined)).toBe(true);
  });
});

describe("sync", () => {
  it("assembles 221 active helpers and recent finishes without exposing a partial update", async () => {
    let stream!: ServerResponse;
    const { c } = await liveRoom(res => reply(res, 200, {}), (req, res) => {
      quietDoor(req, res);
      stream = res;
    });
    const helpers = Array.from({ length: 241 }, (_, n) => ({
      id: "job-" + n, botId: "pixel", pc: "Home", at: 100 + n, state: n < 221 ? "queued" : "done",
    }));
    const send = (offset: number, end: number) => stream.write(`data: ${JSON.stringify({
      kind: "status", working: [], online: [], helpers: helpers.slice(offset, end), offset, more: end < helpers.length,
    })}\n\n`);
    send(0, 200);
    const sync = () => (c as unknown as { syncs: Map<string, { partialHelpers?: unknown[] }> }).syncs.get("r1");
    await until(() => sync()?.partialHelpers?.length === 200);
    expect(c.room("r1")?.helpers).toBeUndefined();
    send(200, 241);
    await until(() => c.room("r1")?.helpers?.length === 241);
    expect(c.room("r1")?.helpers).toEqual(helpers);
  });

  it("shows a remote finish and queued successor to the joined room and its own bot thread only", async () => {
    const { setMyRoomBotTurn } = await import("./joined.ts");
    let stream!: ServerResponse;
    const { c } = await liveRoom(res => reply(res, 200, {}), (req, res) => {
      quietDoor(req, res);
      stream = res;
    });
    const teamBots = [{ id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id }];
    setJoinedState("r1", { ...STATE, teamBots });
    setMyRoomBotTurn("r1", "tb-a", "group-thread", 1);
    const helpers = [
      { id: "one", botId: "pixel", pc: "Home", state: "done", at: 110 },
      { id: "two", botId: "pixel", pc: "Home", state: "queued", at: 120, after: "one" },
    ];
    stream.write(`data: ${JSON.stringify({ kind: "status", working: [], online: [], helpers })}\n\n`);
    await until(() => c.room("r1")?.helpers?.length === 2);
    expect(c.helperRows("a", "group-thread")).toEqual(helpers);
    expect(c.helperRows("a", "private-thread")).toBeUndefined();
    expect(c.helperRows("b", "group-thread")).toBeUndefined();
    expect(c.room("other")).toBeNull();
    endJoined("r1", "removed");
    expect(c.helperRows("a", "group-thread")).toBeUndefined();
  });

  const statusTail = (c: GuestClient) => (c as unknown as { statusPosts: Map<string, Promise<unknown>> }).statusPosts.get("r1");

  async function liveRoom(onStatus: (res: ServerResponse, bots: string[]) => void, onStream = quietDoor) {
    let active = "";
    route = (req, res, body) => {
      if (req.url?.endsWith("/status")) return onStatus(res, JSON.parse(body).working);
      if (req.url?.includes("/stream")) return onStream(req, res);
      return quietDoor(req, res);
    };
    const c = guest({ botTurn: (_, id) => ({ working: id === active }), timing: { retryMs: 20 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-a", "a");
    saveMyRoomBot("r1", "tb-b", "b");
    const set = (id: string) => { active = id; c.botsWorking("r1"); };
    return { c, set };
  }

  it("reasserts idle when a delayed working POST settles between host reset and guest live", async () => {
    let stream!: ServerResponse;
    let reopen!: () => void;
    let apply!: () => void;
    let remote: string[] = [];
    const { c, set } = await liveRoom((res, ids) => {
      const accept = () => { remote = ids; reply(res, 200, {}); };
      if (ids.length) apply = accept;
      else accept();
    }, (req, res) => {
      remote = [];
      if (stream) reopen = () => quietDoor(req, res);
      else quietDoor(req, res);
      stream = res;
    });
    set("tb-a");
    await until(() => !!apply);
    stream.destroy();
    await until(() => !!reopen);
    expect(c.room("r1")?.link).toBe("offline");
    set("");
    const old = statusTail(c);
    apply();
    await old;
    reopen();
    await until(() => c.room("r1")?.link === "live");
    await statusTail(c);
    expect(remote).toEqual([]);
  });

  it("clears a finished bot when its working POST lands after the host reset and the reply is lost", async () => {
    let stream!: ServerResponse;
    let reopen!: () => void;
    let apply!: () => void;
    let remote: string[] = [];
    const received: string[][] = [];
    const { c, set } = await liveRoom((res, ids) => {
      received.push(ids);
      if (ids.length) apply = () => { remote = ids; res.destroy(); };
      else { remote = ids; reply(res, 200, {}); }
    }, (req, res) => {
      remote = [];
      if (stream) reopen = () => quietDoor(req, res);
      else quietDoor(req, res);
      stream = res;
    });
    set("tb-a");
    await until(() => !!apply);
    stream.destroy();
    await until(() => !!reopen);
    expect(c.room("r1")?.link).toBe("offline");
    set("");
    const old = statusTail(c);
    apply();
    await old;
    expect(remote).toEqual(["tb-a"]);
    reopen();
    await until(() => c.room("r1")?.link === "live");
    await statusTail(c);
    expect({ received, remote }).toEqual({ received: [["tb-a"], []], remote: [] });
  });

  it("sends the idle list again after the host transiently rejects the final clear", async () => {
    let remote: string[] = [];
    let count = 0;
    const { c, set } = await liveRoom((res, ids) => {
      if (++count === 2) return reply(res, 503, {});
      remote = ids;
      reply(res, 200, {});
    });
    set("tb-a");
    await statusTail(c);
    set("");
    await statusTail(c);
    set("");
    await statusTail(c);
    expect(remote).toEqual([]);
  });

  it("discards a queued old working list after reconnecting with the same key", async () => {
    const received: string[][] = [];
    let held!: ServerResponse;
    let stream!: ServerResponse;
    let reopen!: () => void;
    const { c, set } = await liveRoom((res, ids) => {
      received.push(ids);
      if (received.length === 1) held = res;
      else reply(res, 200, {});
    }, (req, res) => {
      if (stream) reopen = () => quietDoor(req, res);
      else quietDoor(req, res);
      stream = res;
    });
    set("tb-a");
    await until(() => !!held);
    set("tb-b");
    stream.destroy();
    await until(() => !!reopen);
    set("");
    reopen();
    await until(() => c.room("r1")?.link === "live");
    reply(held, 200, {});
    await statusTail(c);
    expect(received).toEqual([["tb-a"], []]);
  });

  it("keeps a bot's finished status behind its delayed working status", async () => {
    const received: string[][] = [];
    route = (req, res, body) => {
      if (!req.url?.endsWith("/status")) return quietDoor(req, res);
      received.push(JSON.parse(body).working);
      reply(res, 200, { ok: true });
    };
    let working = false;
    const c = guest({ botTurn: () => ({ working }) });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-pete", "pete");

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const request = transport.httpsRequest;
    let statusPosts = 0;
    const send = vi.spyOn(transport, "httpsRequest").mockImplementation(async (req, deps) => {
      if (req.url.endsWith("/status")) {
        statusPosts += 1;
        if (statusPosts === 1) await held;
      }
      return request(req, deps);
    });
    try {
      working = true;
      c.botsWorking("r1");
      await until(() => statusPosts === 1);
      working = false;
      c.botsWorking("r1");
      expect(statusPosts).toBe(1);
      release();
      await until(() => received.length === 2);
      expect(received).toEqual([["tb-pete"], []]);
    } finally {
      release();
      send.mockRestore();
    }
  });

  it.each([false, true])("identifies this PC when resuming an existing membership with cached state %s", async (cached) => {
    route = quietDoor;
    saveJoined("r1", HOST, STATE.me, KEY);
    if (cached) setJoinedState("r1", STATE);
    closeJoinedDb();
    guest().start();
    await until(() => seen.some((row) => row.url.includes("/stream")));
    expect(seen.some((row) => row.url === "/room/v1/join")).toBe(false);
    expect(seen.filter((row) => row.url.includes("/snapshot"))).toHaveLength(cached ? 0 : 1);
    for (const row of seen) expect(row.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "x-wink-device": PC, "x-orbit-room-files": "1", "x-orbit-room-media": "1" });
  });

  it("keeps the live stream when started after joining", async () => {
    route = quietDoor;
    const c = guest();
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    c.start();
    expect(c.room("r1")?.link).toBe("live");
    await c.nameChanged();
    expect(seen.filter((row) => row.url.includes("/stream"))).toHaveLength(1);
  });

  it("reconnects from the newest seq when the heartbeat stops", async () => {
    route = quietDoor;
    const c = guest({ timing: { silenceMs: 200, retryMs: 20 } });
    await c.join(CODE);
    await until(() => seen.filter((row) => row.url.includes("/stream")).length >= 2);
    expect(seen.filter((row) => row.url.includes("/snapshot"))).toHaveLength(1);
  });

  it("stays live on heartbeats alone", async () => {
    route = (req, res) => {
      quietDoor(req, res);
      if (req.url?.includes("/stream")) {
        const ping = setInterval(() => res.write(": ping\n\n"), 50);
        res.once("close", () => clearInterval(ping));
      }
    };
    const c = guest({ timing: { silenceMs: 300, retryMs: 20 } });
    await c.join(CODE);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(seen.filter((row) => row.url.includes("/stream"))).toHaveLength(1);
    expect(c.rooms()[0]).toMatchObject({ link: "live" });
  });

  it("keeps a character split across stream chunks whole", async () => {
    const frame = Buffer.from(`data: ${JSON.stringify({ kind: "entry", entry: { seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Edward" }, text: "안녕 👋" } })}\n\n`);
    const cut = frame.indexOf(Buffer.from("안")) + 1;
    route = (req, res) => {
      if (!req.url?.includes("/stream")) return quietDoor(req, res);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame.subarray(0, cut));
      setTimeout(() => res.write(frame.subarray(cut)), 100);
    };
    const c = guest();
    await c.join(CODE);
    await until(() => (c.room("r1")?.entries.length ?? 0) > 0);
    expect(c.room("r1")?.entries[0]?.text).toBe("안녕 👋");
  });

  it("marks the room removed when the key is refused", async () => {
    route = (req, res) => (req.url === "/room/v1/join" ? quietDoor(req, res) : reply(res, 401, { error: "unauthorized" }));
    const changed = vi.fn();
    await guest({ onChange: changed }).join(CODE);
    await until(() => joinedRoom("r1")?.status === "removed");
    expect(joinedKey("r1")).toBeNull();
    expect(await client!.send("r1", "hi")).toEqual({ ok: false, status: 409, error: "this room is read-only" });
    expect(JSON.stringify(changed.mock.calls)).not.toContain(KEY);
  });

  it("streams from the moved host that answered the snapshot", async () => {
    route = (req, res) => (req.headers.host === HOST ? reply(res, 503, { error: "unavailable" }) : quietDoor(req, res));
    saveJoined("r1", HOST, STATE.me, KEY);
    const c = guest({ bases: () => [BASE, "app.test"], timing: { retryMs: 20 } });
    c.start();
    await until(() => c.rooms()[0]?.link === "live");
    expect(joinedKey("r1")?.relayHost).toBe(MOVED);
    expect(seen.filter((row) => row.url.includes("/stream")).map((row) => row.headers.host)).toEqual([MOVED]);
  });

  it("goes offline and backs off while the host is unreachable", async () => {
    route = (req, res) => (req.url === "/room/v1/join" ? quietDoor(req, res) : reply(res, 503, { error: "phone access is off" }));
    const c = guest({ timing: { retryMs: 100, maxRetryMs: 100 } });
    await c.join(CODE);
    await until(() => seen.length >= 3);
    expect(c.rooms()[0]).toMatchObject({ status: "joined", link: "offline" });
    expect(joinedKey("r1")).not.toBeNull();
  });
});

describe("races and floods", () => {
  const KEY2 = `wkg_${"m".repeat(43)}`;
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const entry = (seq: number) => ({ seq, id: `e${seq}`, at: seq, author: { kind: "host", id: "host", name: "Edward" }, text: `line ${seq}` });
  const urls = (part: string) => seen.filter((row) => row.url.includes(part)).map((row) => row.url);

  it("a failed snapshot after reset is retried before the stream resumes, whatever frames came meanwhile", async () => {
    let snapshots = 0;
    let streams = 0;
    route = (req, res) => {
      if (req.url?.includes("/snapshot")) return ++snapshots === 2 ? reply(res, 503, { error: "phone access is off" }) : quietDoor(req, res);
      if (req.url?.includes("/stream") && ++streams === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame({ kind: "reset" }) + frame({ kind: "entry", entry: entry(5) }) + frame({ kind: "state", state: { ...STATE, version: 2 } }));
        return;
      }
      quietDoor(req, res);
    };
    await guest({ timing: { retryMs: 20 } }).join(CODE);
    await until(() => urls("/stream").length >= 2);
    expect(snapshots).toBe(3);
    expect(urls("/stream")[1]).toBe("/room/v1/rooms/r1/stream?after=0&with=bots&deleted=0");
  });

  it("a late 401 or leave from before a rejoin leaves the new key alone", async () => {
    let joins = 0;
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: { id: "p1", name: "Mina" }, key: ++joins === 1 ? KEY : KEY2 });
      if (req.url?.endsWith("/send")) return void setTimeout(() => reply(res, 401, { error: "unauthorized" }), 200);
      if (req.url?.endsWith("/leave")) return void setTimeout(() => reply(res, 200, { ok: true }), 200);
      quietDoor(req, res);
    };
    const c = guest();
    await c.join(CODE);
    await until(() => urls("/stream").length >= 1);
    const late = [c.send("r1", "old"), c.leave("r1")];
    await until(() => urls("/send").length >= 1 && urls("/leave").length >= 1);
    await c.join(CODE);
    await Promise.all(late);
    expect(joinedRoom("r1")).toMatchObject({ status: "joined" });
    expect(joinedKey("r1")?.key).toBe(KEY2);
  });

  it("a flood of resets costs one snapshot at a time", async () => {
    let streams = 0;
    route = (req, res) => {
      if (req.url?.includes("/snapshot")) return void setTimeout(() => quietDoor(req, res), 200);
      if (req.url?.includes("/stream") && ++streams === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame({ kind: "reset" }).repeat(50));
        return;
      }
      quietDoor(req, res);
    };
    await guest().join(CODE);
    await until(() => urls("/stream").length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(urls("/snapshot")).toHaveLength(2);
  });

  it("queues every send behind a silent host, each waiting its turn", async () => {
    const held: ServerResponse[] = [];
    route = (req, res) => (req.url?.endsWith("/send") ? void held.push(res) : quietDoor(req, res));
    const c = guest();
    await c.join(CODE);
    const queued = Array.from({ length: 21 }, (_, i) => c.send("r1", `m${i}`));
    const last = await Promise.race([queued[20], new Promise((resolve) => setTimeout(() => resolve("waiting"), 300))]);
    expect(last).toBe("waiting");
    route = (req, res) => (req.url?.endsWith("/send") ? reply(res, 503, { error: "phone access is off" }) : quietDoor(req, res));
    for (const res of held) reply(res, 503, { error: "phone access is off" });
    await until(() => held.every((res) => res.writableEnded));
    expect((await Promise.all(queued)).every((result) => !result.ok && result.status === 503)).toBe(true);
  });

  it("a 401 that lands during a leave reads as left", async () => {
    route = (req, res) => {
      if (req.url?.endsWith("/leave")) return void setTimeout(() => reply(res, 200, { ok: true }), 200);
      if (req.url?.endsWith("/send")) return reply(res, 401, { error: "unauthorized" });
      quietDoor(req, res);
    };
    const c = guest();
    await c.join(CODE);
    const leaving = c.leave("r1");
    await until(() => urls("/leave").length >= 1);
    await c.send("r1", "too late");
    await leaving;
    expect(joinedRoom("r1")).toMatchObject({ status: "left" });
  });
});

describe("room alerts on a teammate", () => {
  const entry = (seq: number, author: JoinedEntry["author"], text: string) => `data: ${JSON.stringify({ kind: "entry", entry: { seq, id: `e${seq}`, at: seq, author, text } })}\n\n`;
  const edward = { kind: "host" as const, id: "host", name: "Edward" };
  const mina = { kind: "person" as const, ...STATE.me };
  const ping = (text: string) => [{ chat: "joined:r1", threadId: "joined:r1", room: "Team", name: "Edward", text }];
  const stream = (frames: Array<[number, string]>, state: unknown = STATE) => (req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.includes("/stream")) return quietDoor(req, res);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ kind: "state", state })}\n\n`);
    for (const [ms, frame] of frames) setTimeout(() => res.write(frame), ms);
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("pings someone else's line after the wait and never an own line", async () => {
    route = stream([[0, entry(1, mina, "on my way")], [0, entry(2, edward, "hi")]]);
    const alert = vi.fn();
    const c = guest({ alert, timing: { alertMs: 50 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.entries.length === 2);
    await sleep(200);
    expect(alert.mock.calls).toEqual([ping("hi")]);
  });

  it("stays quiet when the room is read on screen within the wait", async () => {
    route = stream([[0, entry(1, edward, "first")], [400, entry(2, edward, "second")]]);
    const alert = vi.fn();
    const c = guest({ alert, timing: { alertMs: 150 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.entries.length === 1);
    expect((await joinedRoute("POST", "/api/joined/rooms/r1/read", c, async () => ({ seq: 1 })))?.status).toBe(200);
    await until(() => c.room("r1")?.entries.length === 2);
    await sleep(300);
    expect(alert.mock.calls).toEqual([ping("second")]);
  });

  it("stays quiet for a bot handing off to a bot and pings the closing line", async () => {
    const state = { ...STATE, people: [...STATE.people, { id: "p2", name: "JJ" }], bots: [{ id: "b1", name: "Rando", color: "blue" }], teamBots: [{ id: "tb-AAAAAAAAAAAAAAAA", name: "스타줌", color: "", owner: "p2" }] };
    const rando = { kind: "bot" as const, id: "b1", name: "Rando" };
    const star = { kind: "bot" as const, id: "tb-AAAAAAAAAAAAAAAA", name: "스타줌", owner: "p2" };
    route = stream([[0, `data: ${JSON.stringify({ kind: "state", state })}

`], [100, entry(1, rando, "@스타줌 what works for JJ?")], [250, entry(2, star, "@Rando Sat after 7")], [400, entry(3, star, "Done: Sat 7:30. @Edward @JJ")]]);
    const alert = vi.fn();
    const c = guest({ alert, timing: { alertMs: 50 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.entries.length === 3);
    await sleep(200);
    expect(alert.mock.calls).toEqual([[{ chat: "joined:r1", threadId: "joined:r1", room: "Team", name: "스타줌", text: "Done: Sat 7:30. @Edward @JJ" }]]);
  });

  it("keeps the host's typed words beside a file shown by name", async () => {
    const shown = { seq: 1, id: "e1", at: 1, author: edward, text: "@Mina look\n\n[file: Minutes with @Pete.pdf]", typed: "@Mina look" };
    route = stream([[0, `data: ${JSON.stringify({ kind: "entry", entry: shown })}\n\n`]]);
    const onLine = vi.fn();
    const c = guest({ onLine });
    await c.join(CODE);
    await until(() => onLine.mock.calls.length === 1);
    expect(onLine.mock.calls[0]![1]).toEqual(shown);
    expect(joinedEntries("r1", 1)[0]).toMatchObject({ typed: "@Mina look" });
  });

  it("alerts for a picture caption naming a bot without starting a chain", async () => {
    const state = { ...STATE, bots: [{ id: "b1", name: "Wink", color: "blue" }] };
    const caption = {
      seq: 1, id: "e1", at: Date.now(), author: { kind: "bot", id: "b2", name: "Pete" }, text: "Chart from @Wink",
      files: [{ id: "f".repeat(24), name: "cat.png", type: "image/png", bytes: 8, sha256: "0".repeat(64) }],
    };
    const showPicture = stream([[0, `data: ${JSON.stringify({ kind: "entry", entry: caption })}\n\n`]], state);
    route = (req, res) => req.url?.includes("/snapshot") ? reply(res, 200, { head: 0, entries: [], state }) : showPicture(req, res);
    const alert = vi.fn();
    const c = guest({ alert, timing: { alertMs: 0 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.entries.length === 1);
    const entries = joinedEntries("r1", 1);
    expect(c.room("r1")?.state?.bots).toEqual(state.bots);
    await vi.waitFor(() => expect({
      alerts: alert.mock.calls.map(([line]) => line.text),
      chain: botChain(entries, state.bots, [state.host]),
    }).toEqual({ alerts: ["Chart from @Wink"], chain: 0 }));
  });

  it("pings a reconnect replay once with its latest line, then live lines again", async () => {
    const replay = Array.from({ length: 60 }, (_, index): [number, string] => [0, entry(index + 1, edward, `line ${index + 1}`)]);
    route = stream([...replay, [300, entry(61, edward, "live")]]);
    const alert = vi.fn();
    const c = guest({ alert, timing: { alertMs: 100 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.entries.length === 61);
    await sleep(250);
    expect(alert.mock.calls).toEqual([ping("line 60"), ping("live")]);
  });
});

describe("deleted files", () => {
  it("marks a file the host deleted while this PC was away and drops its local copy", async () => {
    const file = { id: "f".repeat(24), name: "notes.txt", type: "text/plain", bytes: 5, sha256: "0".repeat(64) };
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    addJoinedEntries("r1", [{ seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Edward" }, text: "", files: [file] }], 1);
    const cached = join(DATA_DIR, "joined-files", "r1", file.id);
    mkdirSync(join(DATA_DIR, "joined-files", "r1"), { recursive: true });
    writeFileSync(cached, "hello");
    route = (req, res) => {
      quietDoor(req, res);
      if (req.url?.includes("/stream")) res.write(`data: ${JSON.stringify({ kind: "deleted", ids: [file.id] })}

`);
    };
    guest().start();
    await until(() => !existsSync(cached));
    expect(joinedEntries("r1", 5)[0]!.files).toEqual([{ ...file, deleted: true }]);
  });

  it("asks only for deletions past the count it holds, and keeps the host's new count", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    const asked: string[] = [];
    let count: number | undefined = 3;
    route = (req, res) => {
      quietDoor(req, res);
      if (!req.url?.includes("/stream")) return;
      asked.push(new URL(req.url, "https://x").searchParams.get("deleted") ?? "");
      res.write(`data: ${JSON.stringify({ kind: "deleted", ids: ["a".repeat(24)], ...(count === undefined ? {} : { count }) })}\n\n`);
      setTimeout(() => res.destroy(), 50);
    };
    guest({ timing: { retryMs: 10 } }).start();
    await until(() => asked.length >= 2);
    count = undefined;
    await until(() => asked.length >= 4);
    expect(asked.slice(0, 4)).toEqual(["0", "3", "3", "3"]);
  });

  it("holds the count while a deleted file's copy can't be dropped, so the next stream sends it again", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    // Not the last test's id: its stopped client can still be mid-rm on that path, and fs.rm takes a dir made meanwhile
    const copy = join(DATA_DIR, "joined-files", "r1", "b".repeat(24));
    mkdirSync(join(copy, "held"), { recursive: true });
    const asked: string[] = [];
    route = (req, res) => {
      quietDoor(req, res);
      if (!req.url?.includes("/stream")) return;
      asked.push(new URL(req.url, "https://x").searchParams.get("deleted") ?? "");
      res.write(`data: ${JSON.stringify({ kind: "deleted", ids: ["b".repeat(24)], count: 3 })}\n\n`);
      setTimeout(() => res.destroy(), 50);
    };
    guest({ timing: { retryMs: 10 } }).start();
    await until(() => asked.length >= 2);
    expect(asked.slice(0, 2)).toEqual(["0", "0"]);
    removeTestData(copy);
    await until(() => asked.includes("3"));
    expect(existsSync(copy)).toBe(false);
  });
});

describe("teammate media files", () => {
  it("takes a video or audio file back from an upload", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    for (const type of ["video/mp4", "video/quicktime", "video/webm", "video/x-m4v", "audio/mp4", "audio/mpeg", "audio/wav"]) {
      const file = { id: "f".repeat(24), name: "clip", type, bytes: 5, sha256: "0".repeat(64) };
      route = (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ file }));
      };
      expect(await guest().upload("r1", Buffer.from("hello"), "clip", "u".repeat(16), "5")).toMatchObject({ ok: true, value: file });
    }
  });
});

describe("upload deadline", () => {
  it("grows with size so a 1 GB file on a 10 Mbps uplink is not cut", () => {
    expect(uploadDeadline("1000")).toBe(10 * 60_000 + 8);
    expect(uploadDeadline(String(1024 ** 3))).toBeGreaterThan((1024 ** 3 * 8) / 10_000);
    expect(uploadDeadline(undefined)).toBe(uploadDeadline(String(1024 ** 3)));
  });
});

describe("own name", () => {
  it("retries a pending name only when that room reconnects", async () => {
    let name = "Mina Park";
    let online = false;
    let stream: ServerResponse | null = null;
    route = (req, res) => {
      if (req.url?.endsWith("/name")) return reply(res, online ? 200 : 503, online ? { name } : { error: "unavailable" });
      if (req.url?.includes("/stream")) stream = res;
      quietDoor(req, res);
    };
    const c = guest({ joiner: () => ({ name, device: PC }), timing: { retryMs: 20 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    name = "민아";
    await c.nameChanged();
    expect(seen.filter((row) => row.url.endsWith("/name"))).toHaveLength(1);
    saveJoined("r2", HOST, { id: "p2", name: "Mina" }, KEY);
    online = true;
    stream!.destroy();
    await until(() => seen.filter((row) => row.url.includes("/stream")).length === 2);
    await vi.waitFor(() => expect(seen.filter((row) => row.url.endsWith("/name")).map((row) => row.url)).toEqual(["/room/v1/rooms/r1/name", "/room/v1/rooms/r1/name"]));
    await c.nameChanged("r1");
    expect(seen.filter((row) => row.url.endsWith("/name"))).toHaveLength(2);
  });

  it("sends to every joined room, persists the sent name, and follows the current own name", async () => {
    let name = "Mina Park";
    const state = { ...STATE, version: 2, me: { id: "p1", name: "민아 2" }, people: [{ id: "p1", name: "민아 2" }] };
    const streams: ServerResponse[] = [];
    route = (req, res, body) => {
      if (req.url?.endsWith("/name")) {
        expect(JSON.parse(body)).toEqual({ name: "민아" });
        for (const stream of streams) stream.write(`data: ${JSON.stringify({ kind: "state", state })}\n\n`);
        return reply(res, 200, { name: "민아 2" });
      }
      if (req.url?.includes("/stream")) streams.push(res);
      quietDoor(req, res);
    };
    const c = guest({ joiner: () => ({ name, device: PC }) });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveJoined("r2", HOST, { id: "p1", name: "Mina" }, KEY);
    setJoinedSentName("r2", name);
    name = "민아";
    await c.nameChanged();
    await until(() => c.room("r1")?.me.name === "민아 2");
    await c.nameChanged();
    c.stop();
    c.start();
    await c.nameChanged();
    expect(seen.filter((row) => row.url.endsWith("/name")).map((row) => row.url).sort()).toEqual(["/room/v1/rooms/r1/name", "/room/v1/rooms/r2/name"]);
  });

  it("sends name updates again after rejoining a room that answered 404", async () => {
    route = (req, res) => quietDoor(req, res);
    let name = "Mina Park";
    const c = guest({ joiner: () => ({ name, device: PC }) });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    name = "민아";
    await c.nameChanged();
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    name = "이서연";
    await c.nameChanged();
    expect(seen.filter((row) => row.url.endsWith("/name"))).toHaveLength(2);
  });

  it("keeps 404 quiet until the next start across later profile edits", async () => {
    let stream: ServerResponse | null = null;
    route = (req, res) => {
      if (req.url?.includes("/stream")) stream = res;
      quietDoor(req, res);
    };
    let name = "Mina Park";
    const c = guest({ joiner: () => ({ name, device: PC }), timing: { retryMs: 20 } });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    expect(typeof c.nameChanged).toBe("function");
    name = "민아";
    await c.nameChanged();
    name = "이서연";
    await c.nameChanged();
    stream!.destroy();
    await until(() => seen.filter((row) => row.url.includes("/stream")).length === 2 && c.room("r1")?.link === "live");
    await c.nameChanged();
    expect(seen.filter((row) => row.url.endsWith("/name"))).toHaveLength(1);
    expect(c.room("r1")?.me.name).toBe("Mina");
    c.stop();
    c.start();
    await until(() => seen.filter((row) => row.url.endsWith("/name")).length === 2);
  });
});

describe("bot lines", () => {
  const WINK = { id: "b1", name: "Wink", color: "blue" };
  const bot = { kind: "bot", id: "b1", name: "Wink" } as const;
  const line = (seq: number, text: string) => ({ seq, id: `e${seq}`, at: seq, author: bot, text });

  it("asks for bot authors and keeps them with the bot roster", async () => {
    const state = { ...STATE, bots: [WINK] };
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: STATE.me, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 1, entries: [line(1, "hi")], state });
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ kind: "entry", entry: line(2, "done") })}

`);
        return;
      }
      reply(res, 404, { error: "not found" });
    };
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => (c.room("r1")?.entries.length ?? 0) === 2);
    expect(seen.map((row) => row.url).slice(1)).toEqual(["/room/v1/rooms/r1/snapshot?with=bots", "/room/v1/rooms/r1/stream?after=1&with=bots&deleted=0"]);
    expect(c.room("r1")!.entries.map((entry) => entry.author)).toEqual([bot, bot]);
    expect(c.room("r1")!.state!.bots).toEqual([WINK]);
    expect(c.room("r1")!.unread).toBe(2);
  });

  it("hands on each new line once, never a backfill, and a Stop", async () => {
    const mine = { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" } as const;
    const frame = (body: unknown) => `data: ${JSON.stringify(body)}

`;
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: STATE.me, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 1, entries: [line(1, "@Pete old")], state: STATE });
      if (req.url?.includes("/bot-send")) return reply(res, 200, { entry: { seq: 4, id: "e4", at: 4, author: mine, text: "@Wink yours" } });
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame({ kind: "entry", entry: line(2, "@Pete new") }) + frame({ kind: "entry", entry: line(2, "@Pete new") }));
        res.write(frame({ kind: "entry", entry: { seq: 3, id: "e3", at: 3, author: { kind: "person", ...STATE.me }, text: "@Pete hi" } }) + frame({ kind: "stop" }));
        return;
      }
      reply(res, 404, { error: "not found" });
    };
    const onLine = vi.fn();
    const onStop = vi.fn();
    const c = guest({ onLine, onStop });
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => onStop.mock.calls.length === 1);
    expect(c.room("r1")!.entries).toHaveLength(3);
    saveMyRoomBot("r1", "tb-pete", "local");
    await c.botSend("r1", "tb-pete", "@Wink yours");
    expect(onLine.mock.calls.map(([roomId, entry]) => [roomId, entry.id])).toEqual([["r1", "e2"], ["r1", "e3"], ["r1", "e4"]]);
    expect(onStop).toHaveBeenCalledWith("r1");
  });

  it("backs off and unrefs live-stream bot answer retries, resets on success, and clears on stop", async () => {
    const mine = { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" } as const;
    route = quietDoor;
    const c = guest({ timing: { retryMs: 1_000, maxRetryMs: 2_500, silenceMs: 60_000 } });
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-pete", "local");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const scheduled: Array<{ delay: unknown; unref: ReturnType<typeof vi.spyOn> }> = [];
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        const handle = realSetTimeout(fn, delay, ...args);
        scheduled.push({ delay, unref: vi.spyOn(handle, "unref") });
        return handle;
      }) as typeof setTimeout);
      const responses = [
        ...Array.from({ length: 6 }, () => ({ status: 503, body: { error: "busy" } })),
        { status: 200, body: { entry: { seq: 1, id: "e1", at: 1, author: mine, text: "first" } } },
        { status: 429, body: { error: "slow down" } },
        { status: 429, body: { error: "slow down" } },
      ];
      let posts = 0;
      const realRequest = transport.httpsRequest;
      vi.spyOn(transport, "httpsRequest").mockImplementation(async (req, deps) => {
        if (!req.url.endsWith("/bot-send")) return realRequest(req, deps);
        const next = responses[posts++];
        if (!next) throw new Error(`unexpected bot-send #${posts}`);
        return { status: next.status, contentType: "application/json", body: Buffer.from(JSON.stringify(next.body)) };
      });

      await c.botSend("r1", "tb-pete", "first");
      expect(posts).toBe(2);
      expect(scheduled.map((t) => t.delay)).toEqual([1_000]);
      expect(scheduled[0]!.unref).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(999);
      expect(posts).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(posts).toBe(4);
      expect(scheduled.map((t) => t.delay)).toEqual([1_000, 2_000]);
      expect(scheduled[1]!.unref).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(posts).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(posts).toBe(6);
      expect(scheduled.map((t) => t.delay)).toEqual([1_000, 2_000, 2_500]);
      expect(scheduled[2]!.unref).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_500);
      expect(posts).toBe(7);
      expect(scheduled).toHaveLength(3);

      await c.botSend("r1", "tb-pete", "second");
      expect(posts).toBe(8);
      expect(scheduled.map((t) => t.delay)).toEqual([1_000, 2_000, 2_500, 1_000]);
      expect(scheduled[3]!.unref).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(posts).toBe(9);
      expect(scheduled.map((t) => t.delay)).toEqual([1_000, 2_000, 2_500, 1_000, 2_000]);
      expect(scheduled[4]!.unref).toHaveBeenCalledTimes(1);

      c.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(posts).toBe(9);
    } finally {
      c.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("clears pending bot answer retry timer and backoff when the stream disconnects", async () => {
    let stream: ServerResponse | null = null;
    route = (req, res) => {
      if (req.url?.includes("/stream")) stream = res;
      quietDoor(req, res);
    };
    const waiters: Array<{ want: string; resolve: () => void }> = [];
    const c = guest({
      timing: { retryMs: 1_000, maxRetryMs: 4_000, silenceMs: 60_000 },
      onChange: () => {
        const link = c.room("r1")?.link;
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.want === link) waiters.splice(i, 1)[0]!.resolve();
        }
      },
    });
    const waitLink = (want: string) =>
      c.room("r1")?.link === want ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ want, resolve }));
    expect((await c.join(CODE)).ok).toBe(true);
    await waitLink("live");
    saveMyRoomBot("r1", "tb-pete", "local");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const delays: unknown[] = [];
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        delays.push(delay);
        return realSetTimeout(fn, delay, ...args);
      }) as typeof setTimeout);
      const cleared: unknown[] = [];
      const realClearTimeout = globalThis.clearTimeout;
      vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: NodeJS.Timeout) => {
        if (handle) cleared.push(handle);
        return realClearTimeout(handle);
      }) as typeof clearTimeout);
      let posts = 0;
      const realRequest = transport.httpsRequest;
      vi.spyOn(transport, "httpsRequest").mockImplementation(async (req, deps) => {
        if (!req.url.endsWith("/bot-send")) return realRequest(req, deps);
        posts += 1;
        return { status: 429, contentType: "application/json", body: Buffer.from(JSON.stringify({ error: "slow down" })) };
      });

      await c.botSend("r1", "tb-pete", "retry me");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(posts).toBe(2);
      expect(delays).toEqual([1_000, 2_000]);

      const clearedBefore = cleared.length;
      const offline = waitLink("offline");
      stream!.destroy();
      await offline;
      expect(cleared.length).toBeGreaterThan(clearedBefore);

      // Reconnect timer fires at 1_000 ms; once live, postAnswers restarts backoff at 1_000 ms (not 4_000 ms).
      delays.length = 0;
      const liveAgain = waitLink("live");
      await vi.advanceTimersByTimeAsync(1_000);
      await liveAgain;
      await vi.advanceTimersByTimeAsync(0);
      expect(posts).toBe(3);
      expect(delays.filter((d) => d !== 60_000)).toEqual([1_000]);
    } finally {
      c.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("never posts a picture's caption to a host that can't take the picture", async () => {
    const mine = { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" } as const;
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: STATE.me, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 0, entries: [], state: STATE });
      // an older door: bot-send takes the words and drops fileIds
      if (req.url?.includes("/bot-send")) return reply(res, 200, { entry: { seq: 1, id: "e1", at: 1, author: mine, text: "A cat" } });
      reply(res, 404, { error: "not found" });
    };
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    expect(await c.botPicture("r1", "tb-pete", "A cat", "e1", "cat.png", Buffer.from([1]), new AbortController().signal)).toMatchObject({ ok: false, status: 404 });
    expect(seen.filter((row) => row.url.includes("/bot-send"))).toEqual([]);
  });

  it("reads an older host's state with no bots as none", async () => {
    const { bots: _bots, ...older } = STATE;
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: STATE.me, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 0, entries: [], state: older });
      reply(res, 404, { error: "not found" });
    };
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => Boolean(c.room("r1")?.state));
    expect(c.room("r1")!.state!.bots).toEqual([]);
  });
});

describe("reactions", () => {
  it("keeps the emoji row off for an older host that sends no reactions frame", async () => {
    route = quietDoor;
    const c = guest();
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(c.room("r1")?.canReact).toBe(false);
  });

  it("turns it on with the host's first reactions frame and routes a toggle to the door", async () => {
    route = (req, res, body) => {
      if (req.url?.includes("/stream")) {
        quietDoor(req, res);
        res.write(`data: ${JSON.stringify({ kind: "reactions", reset: true, lines: [{ id: "e1", marks: [{ emoji: "👍", by: "host" }] }] })}\n\n`);
        return;
      }
      if (req.url === "/room/v1/rooms/r1/react") return reply(res, 200, { marks: [{ emoji: "👍", by: "host" }, ...(JSON.parse(body).emoji === "😂" ? [{ emoji: "😂", by: "person:p1" }] : [])] });
      quietDoor(req, res);
    };
    const c = guest();
    await c.join(CODE);
    addJoinedEntries("r1", [{ seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Edward" }, text: "hi" }], 1);
    await until(() => c.room("r1")?.canReact === true);
    expect(c.room("r1")?.entries[0]?.reactions).toEqual([{ emoji: "👍", by: "host" }]);
    const res = await joinedRoute("POST", "/api/joined/rooms/r1/entries/e1/reactions", c, async () => ({ emoji: "😂" }));
    expect(res?.status).toBe(200);
    expect(JSON.parse(seen.find((row) => row.url === "/room/v1/rooms/r1/react")!.body)).toEqual({ entryId: "e1", emoji: "😂" });
    expect(c.room("r1")?.entries[0]?.reactions).toHaveLength(2);
  });
});

it("clears a finished bot when the host applied working but its response was lost", async () => {
  const received: string[][] = [];
  let hostWorking: string[] = [];
  let working = false;
  route = (req, res, body) => {
    if (!req.url?.endsWith("/status")) return quietDoor(req, res);
    hostWorking = JSON.parse(body).working;
    received.push(hostWorking);
    if (received.length === 1) return res.destroy();
    reply(res, 200, {});
  };
  const c = guest({ botTurn: () => ({ working }) });
  const drain = () => (c as unknown as { statusPosts: Map<string, Promise<unknown>> }).statusPosts.get("r1");
  await c.join(CODE);
  await until(() => c.room("r1")?.link === "live");
  saveMyRoomBot("r1", "tb-a", "a");
  working = true;
  c.botsWorking("r1");
  await drain();
  expect(hostWorking).toEqual(["tb-a"]);
  expect(c.room("r1")?.link).toBe("live");
  working = false;
  c.botsWorking("r1");
  await drain();
  c.botsWorking("r1");
  await drain();
  expect({ received, hostWorking }).toEqual({ received: [["tb-a"], []], hostWorking: [] });
});

describe("people's Settings photos on a joined PC", () => {
  const PORTRAIT = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
  const V = portraitVersion(PORTRAIT);
  const PHOTOS = { ...STATE, version: 2, hostPhoto: V, people: [{ id: "p1", name: "Mina" }, { id: "p2", name: "Peter", photo: V }] };
  const photoRoute = (c: GuestClient, personId: string, v = V) =>
    roomPhotoRoute("GET", `/api/room-photos/r1/${personId}`, new URLSearchParams({ v }), async () => ({}), { joined: c, avatar: () => undefined, hostChanged: () => {} });
  // the photo route looks in rooms.db first for a room this PC hosts
  afterEach(() => closeRoomsDb());

  it("receives each person's photo version in the group state and loads each picture from the host once", async () => {
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: { id: "p1", name: "Mina" }, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 0, entries: [], state: PHOTOS });
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return void res.write(`data: ${JSON.stringify({ kind: "state", state: PHOTOS })}\n\n`);
      }
      if (req.url === "/room/v1/rooms/r1/photos/p2" || req.url === "/room/v1/rooms/r1/photos/host") return reply(res, 200, { portrait: PORTRAIT });
      reply(res, 404, { error: "not found" });
    };
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => joinedRoom("r1")?.state?.people[1]?.photo === V);
    expect(joinedRoom("r1")?.state?.hostPhoto).toBe(V);
    expect(c.room("r1")?.state?.people[1]).toEqual({ id: "p2", name: "Peter", photo: V });
    const image = Buffer.from(PORTRAIT.split(",")[1]!, "base64");
    expect(await photoRoute(c, "p2")).toEqual({ status: 200, image });
    expect(await photoRoute(c, "p2")).toEqual({ status: 200, image });
    expect(await photoRoute(c, "host")).toEqual({ status: 200, image });
    expect(seen.filter((call) => call.url.includes("/photos/")).map((call) => call.url)).toEqual(["/room/v1/rooms/r1/photos/p2", "/room/v1/rooms/r1/photos/host"]);
    // a version the host did not name is never asked for
    expect(await photoRoute(c, "p2", "x".repeat(16))).toMatchObject({ status: 404 });
    expect(await photoRoute(c, "p1")).toMatchObject({ status: 404 });
    expect(seen.filter((call) => call.url.includes("/photos/"))).toHaveLength(2);
  });

  it("asks again for a changed photo and drops a cleared one", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", PHOTOS);
    let portrait = PORTRAIT;
    route = (_req, res) => reply(res, 200, { portrait });
    const c = guest();
    expect(await c.photo("r1", "p2", V)).toEqual(Buffer.from(PORTRAIT.split(",")[1]!, "base64"));
    const bytes = Buffer.from(PORTRAIT.split(",")[1]!, "base64");
    bytes[60] = bytes[60]! ^ 0x5a;
    portrait = `data:image/webp;base64,${bytes.toString("base64")}`;
    const changed = portraitVersion(portrait);
    setJoinedState("r1", { ...PHOTOS, version: 3, people: [STATE.people[0]!, { id: "p2", name: "Peter", photo: changed }] });
    expect(await c.photo("r1", "p2", changed)).toEqual(bytes);
    setJoinedState("r1", { ...PHOTOS, version: 4, people: [STATE.people[0]!, { id: "p2", name: "Peter" }] });
    expect(await c.photo("r1", "p2", changed)).toBeNull();
    expect(seen).toHaveLength(2);
  });

  it("shows initials for an older host and never asks it again in a loop", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", PHOTOS);
    route = (_req, res) => reply(res, 404, { error: "not found" });
    const c = guest();
    for (let n = 0; n < 3; n++) expect(await c.photo("r1", "p2", V)).toBeNull();
    expect(seen).toHaveLength(1);
    // sending this PC's own photo to an older host: a plain 404 the window keeps and does not retry
    const sent = await joinedRoute("POST", "/api/joined/rooms/r1/photo", c, async () => ({ portrait: PORTRAIT }));
    expect(sent).toEqual({ status: 404, body: { error: "not found" } });
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/room/v1/rooms/r1/photo", body: JSON.stringify({ portrait: PORTRAIT }) });
  });

  it("asks again after the host was only busy", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", PHOTOS);
    let busy = true;
    route = (_req, res) => (busy ? reply(res, 503, { error: "unavailable" }) : reply(res, 200, { portrait: PORTRAIT }));
    const c = guest();
    expect(await c.photo("r1", "p2", V)).toBeNull();
    busy = false;
    expect(await c.photo("r1", "p2", V)).not.toBeNull();
    expect(seen).toHaveLength(2);
  });

  it("an older joined PC's state reader keeps working with the new fields", () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    expect(setJoinedState("r1", PHOTOS)).toBe(true);
    expect(guest().room("r1")?.state?.people.map((person) => person.name)).toEqual(["Mina", "Peter"]);
  });
});

describe("each bot's model on a joined PC", () => {
  const OPUS = { kind: "claudeAgent", label: "Claude Opus 5.5" };
  const SOL = { kind: "codex", label: "GPT-6.2 Sol" };
  const MODELS = {
    ...STATE, version: 2,
    bots: [{ id: "h-wink", name: "Wink", color: "purple", model: { ...OPUS, account: "edward@example.com" } }],
    teamBots: [
      { id: "tb-pete", name: "Pete", color: "teal", owner: "p1", model: SOL },
      { id: "tb-ivy", name: "Ivy", color: "pink", owner: "p2", model: { kind: "claudeAgent", label: "x".repeat(41) } },
      { id: "tb-old", name: "Old", color: "blue", owner: "p2" },
    ],
  };

  it("reads every bot's engine and model name, dropping extra fields and bad labels but keeping the bot", async () => {
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: { id: "p1", name: "Mina" }, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 0, entries: [], state: MODELS });
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return void res.write(`data: ${JSON.stringify({ kind: "state", state: MODELS })}\n\n`);
      }
      reply(res, 404, { error: "not found" });
    };
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => joinedRoom("r1")?.state?.teamBots?.length === 3);
    const state = c.room("r1")?.state;
    expect(state?.bots).toEqual([{ id: "h-wink", name: "Wink", color: "purple", model: OPUS }]);
    expect(state?.teamBots?.map((bot) => [bot.name, bot.model])).toEqual([["Pete", SOL], ["Ivy", undefined], ["Old", undefined]]);
    expect(JSON.stringify(state)).not.toContain("example.com");
    // an older host sends no model: every bot simply has none
    expect(setJoinedState("r1", { ...STATE, version: 3, teamBots: [{ id: "tb-old", name: "Old", color: "blue", owner: "p2" }] })).toBe(true);
    expect(guest().room("r1")?.state?.teamBots).toEqual([{ id: "tb-old", name: "Old", color: "blue", owner: "p2" }]);
  });

  it("sends only this PC's own bot's engine and model name to the host", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    saveMyRoomBot("r1", "tb-pete", "local");
    route = (_req, res) => reply(res, 200, { ok: true });
    const c = guest();
    expect(await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-pete/model", c, async () => ({ model: { ...SOL, account: "mina@example.com", effort: "high" } }))).toEqual({ status: 200, body: { updated: true } });
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/room/v1/rooms/r1/bot-model", body: JSON.stringify({ id: "tb-pete", model: SOL }) });
    // a bad label never leaves, and nobody else's bot is sent
    expect(await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-pete/model", c, async () => ({ model: { kind: "codex", label: "mina@example.com" } }))).toMatchObject({ status: 400 });
    expect(await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-ivy/model", c, async () => ({ model: SOL }))).toMatchObject({ status: 404 });
    expect(seen.filter((call) => call.url.endsWith("/bot-model"))).toHaveLength(1);
    // no model clears it
    await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-pete/model", c, async () => ({}));
    expect(seen.at(-1)?.body).toBe(JSON.stringify({ id: "tb-pete" }));
  });

  it("an older host answers 404 once, and the window keeps it without asking again", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    saveMyRoomBot("r1", "tb-pete", "local");
    route = (_req, res) => reply(res, 404, { error: "not found" });
    const sent = await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-pete/model", guest(), async () => ({ model: SOL }));
    expect(sent).toEqual({ status: 404, body: { error: "not found" } });
    expect(seen.filter((call) => call.url.endsWith("/bot-model"))).toHaveLength(1);
  });
});

it("returns 401 from botSend instead of queued when the host revokes access", async () => {
  route = (req, res) => {
    if (req.url?.endsWith("/bot-send")) return reply(res, 401, { error: "unauthorized" });
    quietDoor(req, res);
  };
  const c = guest();
  expect((await c.join(CODE)).ok).toBe(true);
  await until(() => c.room("r1")?.link === "live");
  saveMyRoomBot("r1", "tb-pete", "local");
  expect(await c.botSend("r1", "tb-pete", "hello")).toEqual({ ok: false, status: 401, error: "unauthorized" });
  expect(joinedRoom("r1")?.status).toBe("removed");
});
