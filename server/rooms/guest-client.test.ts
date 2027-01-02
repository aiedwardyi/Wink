import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { botChain } from "../../shared/bot-chain.ts";
import { DATA_DIR } from "../config.ts";
import { appendMessage } from "../message-db.ts";
import { saveGroupPlan } from "../group-steps.ts";
import * as transport from "../phone-relay/https.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { GuestClient, movedHosts, roomCodeHost, uploadDeadline, type GuestClientDeps, type PostedLines } from "./guest-client.ts";
import * as joinedFiles from "./joined-files.ts";
import { addJoinedEntries, closeJoinedDb, endJoined, holdMyBotAsk, joinedDeletedCount, joinedEntries, joinedFile, joinedKey, joinedRoom, joinedStandIns, nextBotAnswer, removeJoined, saveJoined, saveJoinedCode, saveMyRoomBot, seatTaken, setJoinedLinks, setJoinedSentName, setJoinedState, setMyRoomBotTurn, strikeEcho, takenEchoes, type JoinedEntry, sentLine } from "./joined.ts";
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
const guests: GuestClient[] = [];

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
  for (const each of guests.splice(0)) each.stop();
  vi.unstubAllEnvs();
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

const guest = (deps: Partial<GuestClientDeps> = {}) => {
  client = new GuestClient({ bases: () => [BASE], joiner: () => ({ name: "Mina Park", device: PC }), https, ...deps });
  guests.push(client);
  return client;
};

const until = async (test: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

it.each([0, 120_000, -120_000])("tells when the host's bot began on this PC's clock, with the host's %i ms off", async (off) => {
  saveJoined("r1", HOST, STATE.me, KEY);
  const began = Date.now() - 50_000;
  route = (req, res) => {
    if (!req.url?.includes("/stream")) return quietDoor(req, res);
    res.writeHead(200, { "content-type": "text/event-stream", date: new Date(Date.now() + off).toUTCString() });
    res.write(`data: ${JSON.stringify({ kind: "state", state: STATE })}\n\n`);
    res.write(`data: ${JSON.stringify({ kind: "status", working: [{ id: "b1", since: began + off }], online: [] })}\n\n`);
  };
  const c = guest();
  c.start();
  await until(() => c.room("r1")?.working.length === 1);
  expect(Math.abs(c.room("r1")!.working[0]!.since - began)).toBeLessThanOrEqual(off ? 1_000 : 0);
});

it.each([0, 120_000, -120_000])("keeps when the host's bot began when an answer is five seconds on its way, with the host's clock %i ms off", async (off) => {
  saveJoined("r1", HOST, STATE.me, KEY);
  const real = Date.now;
  let passed = 0, streams = 0;
  vi.spyOn(Date, "now").mockImplementation(() => real() + passed);
  const began = Date.now() - 50_000;
  const working = [{ id: "b1", since: began + off }];
  let open: ServerResponse;
  route = (req, res) => {
    if (!req.url?.includes("/stream")) return quietDoor(req, res);
    res.writeHead(200, { "content-type": "text/event-stream", date: new Date(Date.now() + off).toUTCString() });
    if (streams++) {
      passed += 5_000;
      working.push({ id: "b2", since: Date.now() - 5_000 + off });
    }
    res.write(`data: ${JSON.stringify({ kind: "status", working, online: [] })}\n\n`);
    open = res;
  };
  try {
    const c = guest({ timing: { retryMs: 20, maxRetryMs: 20 } });
    c.start();
    await until(() => c.room("r1")?.working.length === 1);
    const first = c.room("r1")!.working[0]!.since;
    open!.destroy();
    await until(() => c.room("r1")?.working.length === 2);
    const [b1, b2] = c.room("r1")!.working;
    expect(b1!.since).toBe(first);
    expect(Math.abs(b2!.since - (Date.now() - 5_000))).toBeLessThanOrEqual(1_500);
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
});

it("keeps a start and counts the next one right after the host's clock was set back", async () => {
  saveJoined("r1", HOST, STATE.me, KEY);
  const began = Date.now() - 50_000;
  const working = [{ id: "b1", since: began }];
  let open: ServerResponse, off = 0;
  route = (req, res) => {
    if (!req.url?.includes("/stream")) return quietDoor(req, res);
    res.writeHead(200, { "content-type": "text/event-stream", date: new Date(Date.now() + off).toUTCString() });
    res.write(`data: ${JSON.stringify({ kind: "status", working, online: [] })}\n\n`);
    open = res;
  };
  const c = guest({ timing: { retryMs: 20, maxRetryMs: 20 } });
  c.start();
  await until(() => c.room("r1")?.working.length === 1);
  off = -60_000;
  const next = Date.now();
  working.push({ id: "b2", since: next + off });
  open!.destroy();
  await until(() => c.room("r1")?.working.length === 2);
  const [b1, b2] = c.room("r1")!.working;
  expect(b1!.since).toBe(began);
  expect(Math.abs(b2!.since - next)).toBeLessThanOrEqual(1_000);
});

it("carries owner requests once, with this PC's key, and never queues a failed change", async () => {
  const me = { id: "p1", name: "Edward", host: true as const };
  const state = { ...STATE, me, removed: [{ id: "p2", name: "Joon" }] };
  saveJoined("r1", HOST, me, KEY, CODE.replace("inv1", "seat_room"));
  setJoinedState("r1", { ...STATE, me });
  const c = guest();
  const edit = (body: unknown, bot = false) => joinedRoute("POST", "/api/joined/rooms/r1/owner", c, async () => body, undefined, undefined, undefined, bot);
  route = (req, res, body) => {
    if (req.url?.includes("/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ kind: "state", state: { ...state, version: 2 } })}\n\n`);
    } else if (req.url?.endsWith("/owner")) {
      if (JSON.parse(body).bulletin) reply(res, 503, { error: "unavailable" });
      else reply(res, 200, { ok: true });
    } else quietDoor(req, res);
  };
  c.start();
  await until(() => c.room("r1")?.state?.version === 2);
  expect(c.room("r1")?.state?.removed).toEqual(state.removed);
  expect((await edit({ deleteGroup: true }, true))?.status).toBe(403);
  expect((await edit({ name: "New", pinned: true }))?.status).toBe(400);
  expect(await edit({ bulletin: "Draft" })).toEqual({ status: 503, body: { error: "unavailable" } });
  expect(await edit({ name: "New" })).toEqual({ status: 200, body: { ok: true } });
  const sent = seen.filter(({ url }) => url.endsWith("/owner"));
  expect(sent.map(({ body }) => JSON.parse(body))).toEqual([{ bulletin: "Draft" }, { name: "New" }]);
  expect(sent[0]).toMatchObject({ url: "/room/v1/rooms/r1/owner", headers: { authorization: `Bearer ${KEY}` } });
});

it("takes the guest link from the host and keeps the member's key on this PC", async () => {
  saveJoined("r1", HOST, STATE.me, KEY);
  const c = guest();
  const url = `https://${HOST}/guest#AbCdEfGhIjKl.${"s".repeat(43)}`;
  route = (_req, res) => reply(res, 200, { on: true, open: true, url, guests: [] });
  expect(await c.guestLink("r1", "make")).toEqual({ ok: true, value: { on: true, open: true, url, guests: [] } });
  expect(seen[0]).toMatchObject({ url: "/room/v1/rooms/r1/guest-link", headers: { "x-orbit-room-visitors": "1" }, body: JSON.stringify({ action: "make" }) });
  await c.guestLink("r1", "remove", "visitor-one");
  expect(seen[1]!.body).toBe(JSON.stringify({ action: "remove", guest: "visitor-one" }));
  route = (_req, res) => reply(res, 200, { on: true, url: url.replace(HOST, MOVED), guests: [] });
  expect((await c.guestLink("r1", "read")).ok).toBe(false);
  const shortUrl = "https://getwink.dev/harbor-cafe-k7mq2x9p";
  route = (_req, res) => reply(res, 200, { on: true, open: true, url, shortUrl, guests: [] });
  expect(await c.guestLink("r1", "make", "harbor-cafe")).toMatchObject({ ok: true, value: { shortUrl } });
  expect(seen.at(-1)!.body).toBe(JSON.stringify({ action: "make", name: "harbor-cafe" }));
  route = (_req, res) => reply(res, 200, { on: true, url, shortUrl: "https://getwink.dev.evil.test/a-k7mq2x9p", guests: [] });
  expect((await c.guestLink("r1", "read")).ok).toBe(false);
});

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

  it("shares this PC's bot only once the host took it, and stops at once even when the host can't be told", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", { ...STATE, workers: [], teamBots: [{ id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id }] });
    saveMyRoomBot("r1", "tb-a", "a");
    let status = 404;
    route = (_req, res) => reply(res, status, {});
    const changed = vi.fn();
    const c = guest({ onChange: changed });
    vi.spyOn(c, "start").mockImplementation(() => {});
    const share = async (on: boolean) => {
      const answer = await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-a/share", c, async () => ({ on }));
      return [answer?.status, joinedRoom("r1")?.state?.teamBots?.[0]?.shared];
    };
    expect(await share(true)).toEqual([404, undefined]);
    expect(changed).not.toHaveBeenCalled();
    status = 200;
    expect(await share(true)).toEqual([200, true]);
    changed.mockClear();
    status = 503;
    expect(await share(false)).toEqual([503, false]);
    expect(changed).toHaveBeenCalledWith("r1");
    expect(await share(true)).toEqual([503, false]);
    expect(seen.map(({ body }) => JSON.parse(body))).toEqual([{ on: true }, { on: true }, { on: false }, { on: true }]);
  });

  it("switches this PC's own bot beside an older host, and tells that host once per connection after its update", async () => {
    const mochi = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", { ...STATE, teamBots: [mochi, { ...mochi, id: "tb-b", owner: "p2" }] });
    saveMyRoomBot("r1", mochi.id, "a");
    route = (_req, res) => reply(res, 404, { error: "not found" });
    const c = guest({ timing: { retryMs: 20 } });
    const share = async (on: boolean, id = mochi.id) => [(await c.shareBot("r1", id, on)).ok, joinedRoom("r1")?.state?.teamBots?.find((bot) => bot.id === id)?.shared];
    expect([await share(true), await share(false), await share(true)]).toEqual([[true, true], [true, false], [true, true]]);
    expect(await share(true, "tb-b")).toEqual([false, undefined]);
    seen = [];
    const says = (version: number, shared?: boolean) => `data: ${JSON.stringify({ kind: "state", state: { ...STATE, version, workers: [], teamBots: [{ ...mochi, shared }] } })}\n\n`;
    let version = 1, hostHas: boolean | undefined;
    route = (req, res) => {
      if (req.method === "POST") return reply(res, 200, { ok: true });
      quietDoor(req, res);
      if (req.url?.includes("/stream")) res.write(says(++version, hostHas) + says(++version, hostHas));
    };
    const told = () => seen.filter(({ url }) => url.endsWith("/share")).map(({ body }) => JSON.parse(body));
    c.start();
    await until(() => joinedRoom("r1")?.state?.version === 3 && told().length > 0);
    expect(told()).toEqual([{ on: true }]);
    hostHas = true;
    server.closeAllConnections();
    await until(() => joinedRoom("r1")?.state?.version === 5);
    expect(told()).toEqual([{ on: true }]);
  });

  it("sends a share and a plan again on the live stream when the host was only busy", async () => {
    const mochi = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", { ...STATE, teamBots: [mochi] });
    saveMyRoomBot("r1", mochi.id, "a");
    setMyRoomBotTurn("r1", mochi.id, "plan-thread", 0);
    saveGroupPlan("plan-thread", mochi.id, 1, { goal: "Cut" });
    route = (_req, res) => reply(res, 404, { error: "not found" });
    const c = guest({ timing: { retryMs: 20 } });
    await c.shareBot("r1", mochi.id, true);
    seen = [];
    const posts = (part: string) => seen.filter(({ url }) => url.endsWith(part)).map(({ body }) => JSON.parse(body));
    route = (req, res) => {
      for (const part of ["/share", "/steps"]) if (req.url?.endsWith(part)) return reply(res, posts(part).length < 3 ? 503 : 200, { ok: true });
      quietDoor(req, res);
      if (req.url?.includes("/stream")) for (const frame of [{ kind: "state", state: { ...STATE, version: 2, workers: [], teamBots: [mochi] } }, { kind: "steps" }]) res.write(`data: ${JSON.stringify(frame)}\n\n`);
    };
    c.start();
    await until(() => posts("/share").length === 3 && posts("/steps").length === 3);
    expect(posts("/share")).toEqual([{ on: true }, { on: true }, { on: true }]);
    expect(posts("/steps").map((plan) => plan.goal)).toEqual(["Cut", "Cut", "Cut"]);
    expect(seen.filter(({ url }) => url.includes("/stream"))).toHaveLength(1);
  });

  it("draws a question its host sends only on the owner's own other PC", async () => {
    saveJoined("r1", HOST, STATE.me, KEY, CODE);
    setJoinedState("r1", STATE);
    const part = JSON.stringify([{ id: "host-ask", botId: "b1", person: { id: "p2", name: "Mina" }, text: "Lunch?" }]);
    route = (req, res) => {
      quietDoor(req, res);
      if (req.url?.includes("/stream")) res.write(`data: ${JSON.stringify({ kind: "ownerAsks", part, offset: 0, more: false })}\n\ndata: ${JSON.stringify({ kind: "state", state: { ...STATE, version: 2 } })}\n\n`);
    };
    const c = guest();
    c.start();
    await until(() => joinedRoom("r1")?.state?.version === 2);
    expect(c.room("r1")?.ownerAsks).toBeUndefined();
    saveJoinedCode("r1", CODE.replace("inv1", "seat_room"));
    expect(c.room("r1")?.ownerAsks).toHaveLength(1);
  });

  it("shares and stops only with the host where the same person's other PC hosts", async () => {
    saveJoined("r1", HOST, STATE.me, KEY, CODE.replace("inv1", "seat_room"));
    setJoinedState("r1", { ...STATE, teamBots: [{ id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id, shared: true }] });
    saveMyRoomBot("r1", "tb-a", "a");
    let status = 503;
    route = (_req, res) => reply(res, status, {});
    const c = guest();
    const share = async (on: boolean) => [(await c.shareBot("r1", "tb-a", on)).ok, joinedRoom("r1")?.state?.teamBots?.[0]?.shared];
    expect(await share(false)).toEqual([false, true]);
    status = 200;
    expect(await share(false)).toEqual([true, false]);
    expect(await share(true)).toEqual([true, true]);
  });

  it("still takes the older per-person switch through the local route and shows it on the room", async () => {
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

  it.each([["itself", null, ["@Mochi first?"]], ["nothing over a newer one that waits", "wait", ["@Mochi second?"]], ["nothing over a newer one already answered", "deny", []]] as const)("a refused share gives back %s", async (_what, newer, left) => {
    saveJoined("r1", HOST, STATE.me, KEY);
    const bot = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    setJoinedState("r1", { ...STATE, teamBots: [bot] });
    saveMyRoomBot("r1", bot.id, "a");
    addJoinedEntries("r1", ["first", "second"].map((text, index) => ({ seq: index + 1, id: `e${index + 1}`, at: 1, text: `@Mochi ${text}?`, author: { kind: "host" as const, id: "host" as const, name: "Edward" } })), 2);
    holdMyBotAsk("r1", bot.id, "host", "e1");
    let door: ServerResponse | undefined;
    route = (_req, res) => { door = res; };
    const c = guest();
    const cards = () => c.room("r1")?.ownerAsks ?? [];
    const tap = c.answerOwnerAsk("r1", cards()[0]!.id, "share");
    await until(() => Boolean(door));
    expect(cards()).toEqual([]);
    if (newer) holdMyBotAsk("r1", bot.id, "host", "e2");
    if (newer === "deny") await c.answerOwnerAsk("r1", cards()[0]!.id, "deny");
    reply(door!, 503, {});
    expect((await tap).ok).toBe(false);
    closeJoinedDb();
    expect(cards().map((ask) => ask.text)).toEqual(left);
  });

  it.each(["the bot's menu", "the newer question", "the owner's other PC, which hosts"])("a share from %s starts each waiting question once, oldest first", async (where) => {
    const bot = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    const elsewhere = where.startsWith("the owner's");
    saveJoined("r1", HOST, STATE.me, KEY, elsewhere ? CODE.replace("inv1", "seat_room") : undefined);
    const held = { ...STATE, people: [...STATE.people, { id: "p2", name: "Pete" }], teamBots: [bot] };
    setJoinedState("r1", held);
    saveMyRoomBot("r1", bot.id, "a");
    addJoinedEntries("r1", [
      { seq: 1, id: "e1", at: 1, text: "@Mochi first?", author: { kind: "host", id: "host", name: "Edward" } },
      { seq: 2, id: "e2", at: 1, text: "@Mochi second?", author: { kind: "person", id: "p2", name: "Pete" } },
    ], 2);
    holdMyBotAsk("r1", bot.id, "host", "e1");
    holdMyBotAsk("r1", bot.id, "p2", "e2");
    const state = (on: boolean) => `data: ${JSON.stringify({ kind: "state", state: { ...held, version: STATE.version + (on ? 1 : 2), teamBots: [{ ...bot, shared: on }] } })}\n\n`;
    route = (req, res) => {
      if (!req.url?.includes("/stream")) return reply(res, 200, { ok: true });
      res.writeHead(200, { "content-type": "text/event-stream" });
      // on and off again before anybody looks
      if (elsewhere) res.write(state(true) + state(false));
    };
    const onAllowed = vi.fn();
    const c = guest({ onAllowed });
    if (elsewhere) c.start();
    else if (where === "the newer question") expect((await c.answerOwnerAsk("r1", c.room("r1")!.ownerAsks![1]!.id, "share")).ok).toBe(true);
    else for (const on of [true, false, true]) expect((await c.shareBot("r1", bot.id, on)).ok).toBe(true);
    await until(() => onAllowed.mock.calls.length >= 2);
    expect(onAllowed.mock.calls).toEqual([["r1", bot.id, "e1"], ["r1", bot.id, "e2"]]);
    expect(c.room("r1")!.ownerAsks).toBeUndefined();
  });

  it("keeps a question and takes no yes while the bot list did not load; a no still counts", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    const bot = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    setJoinedState("r1", { ...STATE, teamBots: [bot] });
    saveMyRoomBot("r1", bot.id, "a");
    addJoinedEntries("r1", [{ seq: 1, id: "e1", at: 1, text: "@Mochi first?", author: { kind: "host", id: "host", name: "Edward" } }], 1);
    const onAllowed = vi.fn();
    let loaded = false;
    const c = guest({ onAllowed, hasBot: () => loaded });
    const card = () => c.room("r1")?.ownerAsks?.[0]?.id;
    for (const yes of ["allow", "share"]) {
      holdMyBotAsk("r1", bot.id, "host", "e1");
      const id = card()!;
      loaded = false;
      expect([(await c.answerOwnerAsk("r1", id, yes)).ok, card()]).toEqual([false, id]);
    }
    expect(onAllowed).not.toHaveBeenCalled();
    loaded = true;
    expect((await c.answerOwnerAsk("r1", card()!, "allow")).ok).toBe(true);
    expect(onAllowed.mock.calls).toEqual([["r1", bot.id, "e1"]]);
    holdMyBotAsk("r1", bot.id, "host", "e1");
    loaded = false;
    expect([(await c.answerOwnerAsk("r1", card()!, "deny")).ok, card()]).toEqual([true, undefined]);
  });

  it("shows no waiting question of a group its host no longer has, and keeps it while the host is only off", async () => {
    saveJoined("r1", HOST, STATE.me, KEY, CODE.replace("inv1", "seat_room"));
    const bot = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    setJoinedState("r1", { ...STATE, teamBots: [bot] });
    saveMyRoomBot("r1", bot.id, "a");
    addJoinedEntries("r1", [{ seq: 1, id: "e1", at: 1, text: "@Mochi first?", author: { kind: "host", id: "host", name: "Edward" } }], 1);
    holdMyBotAsk("r1", bot.id, "host", "e1");
    const part = JSON.stringify([{ id: "host-ask", botId: "b1", person: { id: "p2", name: "Mina" }, text: "Lunch?" }]);
    let status = 200;
    route = (req, res) => {
      if (status !== 200) return reply(res, status, { error: "not found" });
      quietDoor(req, res);
      if (req.url?.includes("/stream")) res.write(`data: ${JSON.stringify({ kind: "ownerAsks", part, offset: 0, more: false })}\n\n`);
    };
    const c = guest({ timing: { retryMs: 20 } });
    const cards = () => c.room("r1")?.ownerAsks?.length ?? 0;
    c.start();
    await until(() => cards() === 2);
    status = 503;
    server.closeAllConnections();
    await until(() => c.room("r1")?.link === "offline");
    expect([cards(), c.room("r1")?.gone]).toEqual([2, undefined]);
    status = 404;
    await until(() => c.room("r1")?.gone === true);
    expect([c.room("r1")?.status, cards()]).toEqual(["joined", 0]);
    status = 200;
    await until(() => c.room("r1")?.link === "live");
    expect([cards(), c.room("r1")?.gone]).toEqual([2, undefined]);
  });

  it("takes lessons to answer from a host only on the owner's own PCs", () => {
    const lessons = [{ id: "l1", botId: "b1", person: { id: "p2", name: "Ben" }, text: "Say hi.", over: "Say hello." }];
    const shown = (code: string) => {
      saveJoined("r1", HOST, STATE.me, KEY, code);
      setJoinedState("r1", { ...STATE, me: { ...STATE.me, host: true }, lessons });
      return guest().room("r1")?.lessons;
    };
    expect([shown(CODE), shown(CODE.replace("inv1", "seat_room"))]).toEqual([undefined, lessons]);
  });

  it("applies a forwarded owner Stop here even if its stream drops", async () => {
    saveJoined("r1", HOST, STATE.me, KEY, CODE.replace("inv1", "seat_room"));
    setJoinedState("r1", { ...STATE, me: { ...STATE.me, host: true } });
    const onStop = vi.fn();
    const c = guest({ onStop });
    vi.spyOn(c, "start").mockImplementation(() => {});
    const stop = () => joinedRoute("POST", "/api/joined/rooms/r1/stop", c, async () => ({ seq: 7 }));
    route = (_req, res) => reply(res, 409, { error: "the room changed" });
    expect((await stop())?.status).toBe(409);
    expect(onStop).not.toHaveBeenCalled();
    route = (req, res) => reply(res, req.url === "/room/v1/rooms/r1/stop" ? 200 : 404, { ok: true, seq: 9 });
    expect((await stop())?.status).toBe(200);
    expect(onStop).toHaveBeenCalledExactlyOnceWith("r1", 9, undefined, undefined);
  });

  it.each([404, 409, 503])("stops this PC's bot at the owner's line when the host cannot stop the room (%i)", async (status) => {
    saveJoined("r1", HOST, STATE.me, KEY, CODE.replace("inv1", "seat_room"));
    setJoinedState("r1", { ...STATE, me: { ...STATE.me, host: true } });
    const c = guest();
    vi.spyOn(c, "start").mockImplementation(() => {});
    const stopMine = vi.fn(async () => {});
    route = (_req, res) => status === 503 ? res.destroy() : reply(res, status, {});
    const result = await joinedRoute("POST", "/api/joined/rooms/r1/stop", c, async () => ({ seq: 7 }), undefined, undefined, stopMine);
    expect(result?.status).toBe(status);
    expect(stopMine).toHaveBeenCalledExactlyOnceWith("r1", 7);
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

  it("keeps this PC's own bot answer read after a restart when it was read before the stream sent it", async () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    const line = (seq: number, author: JoinedEntry["author"]): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, text: "Hi", author });
    addJoinedEntries("r1", [line(1, { kind: "host", id: "host", name: "Edward" })], 1);
    const answer = line(2, { kind: "bot", id: "tb1", name: "MinaBot", owner: STATE.me.id });
    addJoinedEntries("r1", [answer]);
    const c = guest();
    vi.spyOn(c, "start").mockImplementation(() => {});
    expect((await joinedRoute("POST", "/api/joined/rooms/r1/read", c, async () => ({ seq: 2 })))?.status).toBe(200);
    expect(addJoinedEntries("r1", [answer], 2)).toBe(0);
    closeJoinedDb();
    expect(guest().rooms()[0]).toMatchObject({ unread: 0 });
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
  it("takes a line, a notice and a helper whose time is no real date, with the time 0", async () => {
    const times = [1e300, -1e300, null, 8.64e15 + 1, 5];
    const author = { kind: "host", id: "host", name: "Edward" };
    route = (req, res) => {
      quietDoor(req, res);
      if (!req.url?.includes("/stream")) return;
      for (const [index, at] of times.entries()) res.write(`data: ${JSON.stringify({ kind: "entry", entry: { seq: index + 1, id: `e${index}`, at, author, text: `line ${index}` } })}\n\n`);
      res.write(`data: ${JSON.stringify({ kind: "state", state: { ...STATE, version: 2, notice: { entryId: "e0", by: "host", at: 1e300 } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ kind: "status", working: [], online: [], helpers: [{ id: "job-1", botId: "pixel", pc: "Home", at: 1e300, state: "working" }] })}\n\n`);
    };
    const c = guest();
    await c.join(CODE);
    await until(() => c.room("r1")?.helpers?.length === 1);
    const room = c.room("r1")!;
    expect(room.entries.map((entry) => [entry.text, entry.at])).toEqual([["line 0", 0], ["line 1", 0], ["line 2", 0], ["line 3", 0], ["line 4", 5]]);
    expect([room.state?.notice?.at, room.helpers?.[0]?.at]).toEqual([0, 0]);
  });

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

  it("links only this room's working job to its local launch and keeps the session out of bot receipts", async () => {
    let stream!: ServerResponse;
    const { c } = await liveRoom(res => reply(res, 200, {}), (req, res) => {
      quietDoor(req, res);
      stream = res;
    });
    const bot = { id: "tb-a", name: "Mochi", color: "blue", owner: STATE.me.id };
    setJoinedState("r1", { ...STATE, teamBots: [bot] });
    setMyRoomBotTurn("r1", bot.id, "group-thread", 1);
    const job = { id: "custom", botId: bot.id, pc: "Desk", at: 110, state: "working" };
    const helpers = [job, { ...job, id: "next", state: "queued" }, { ...job, id: "elsewhere" }];
    const sessionId = crypto.randomUUID();
    const launch = {
      id: crypto.randomUUID(), role: "bot" as const, kind: "launch" as const, at: 110, helperId: job.id,
      text: `Launched Review\nLabel: Review\nSession: ${sessionId}`, from: { botId: "a", name: bot.name, color: bot.color },
      workerActivity: { state: "working" as const, open: true, at: 110 },
    };
    appendMessage("group-thread", launch);
    appendMessage("other-thread", { ...launch, id: crypto.randomUUID(), helperId: "elsewhere" });
    stream.write(`data: ${JSON.stringify({ kind: "status", working: [], online: [], helpers })}\n\n`);
    await until(() => c.room("r1")?.helpers?.length === 3);
    expect(c.room("r1")?.helpers).toEqual([{ ...job, sessionId }, helpers[1], helpers[2]]);
    expect(c.helperRows("a", "group-thread")).toEqual(helpers);
  });

  it("shows a remote finish and queued successor to the joined room and its own bot thread only", async () => {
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

  it("sends the newest working list again on the live stream until the host took it", async () => {
    const received: string[][] = [];
    const { set } = await liveRoom((res, ids) => {
      received.push(ids);
      reply(res, received.length === 2 || received.length === 3 ? 503 : 200, {});
    });
    set("tb-a");
    await until(() => received.length === 1);
    set("");
    await until(() => received.length === 4);
    expect(received).toEqual([["tb-a"], [], [], []]);
    expect(seen.filter(({ url }) => url.includes("/stream"))).toHaveLength(1);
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

  it("names the message each bot works on, tells a change of it, and leaves out a bot that was stopped", async () => {
    const posts: unknown[] = [];
    route = (req, res, body) => {
      if (!req.url?.endsWith("/status")) return quietDoor(req, res);
      posts.push(JSON.parse(body));
      reply(res, 200, { ok: true });
    };
    let ask: string | null | undefined = "e1";
    const c = guest({ botTurn: () => ({ working: true }), botAsk: () => ask });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-a", "a");
    for (const next of ["e1", "e1", "e2", undefined, null]) {
      ask = next;
      c.botsWorking("r1");
      await statusTail(c);
    }
    expect(posts).toEqual([{ working: ["tb-a"], asks: { "tb-a": "e1" } }, { working: ["tb-a"], asks: { "tb-a": "e2" } }, { working: ["tb-a"], asks: {} }, { working: [], asks: {} }]);
  });

  it.each([false, true])("keeps a helping bot in working for a 1.0.371 host, and splits helping for a current host (current=%s)", async (current) => {
    const posts: Array<{ working: string[]; asks: object; helping?: string[] }> = [];
    route = (req, res, body) => {
      if (current && req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "x-orbit-room-helping": "1" });
        res.write(`data: ${JSON.stringify({ kind: "state", state: STATE })}\n\n`);
        return;
      }
      if (!req.url?.endsWith("/status")) return quietDoor(req, res);
      posts.push(JSON.parse(body));
      reply(res, 200, { ok: true });
    };
    let working = true;
    let since: number | undefined;
    const c = guest({ botTurn: () => ({ working }), botAsk: () => "e1", botHelping: () => since });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-a", "a");
    for (const [turn, helper] of [[true, undefined], [false, 5], [false, undefined]] as const) {
      [working, since] = [turn, helper];
      c.botsWorking("r1");
      await statusTail(c);
    }
    expect(posts).toEqual([
      { working: ["tb-a"], asks: { "tb-a": "e1" } },
      { working: current ? [] : ["tb-a"], asks: {}, helping: ["tb-a"] },
      { working: [], asks: {} },
    ]);
  });

  it("tells the host whom its bots and their helpers work for, only while something runs", async () => {
    const posts: Array<{ held?: string[] }> = [];
    route = (req, res, body) => {
      if (!req.url?.endsWith("/status")) return quietDoor(req, res);
      posts.push(JSON.parse(body));
      reply(res, 200, { ok: true });
    };
    let asks: Array<string | undefined> = [];
    const c = guest({ botTurn: () => ({ working: false }), botHelping: (_room, _id, held) => { for (const ask of asks) held?.add(ask); return asks.length || undefined; } });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-a", "a");
    for (asks of [["e1"], ["e1", "e2", undefined], [undefined], []]) {
      c.botsWorking("r1");
      await statusTail(c);
    }
    expect(posts.map((post) => post.held)).toEqual([["e1"], ["e1", "e2"], [], undefined]);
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
    for (const row of seen) expect(row.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "x-wink-device": PC, "x-orbit-room-files": "1", "x-orbit-room-media": "1", "x-orbit-room-many-files": "1", "x-orbit-room-visitors": "1" });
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

  it("keeps a question's card, shows who still thinks only while the host is there, and lets a card go", async () => {
    const streams: ServerResponse[] = [];
    let up = true;
    route = (req, res) => {
      if (!req.url?.includes("/stream")) return quietDoor(req, res);
      if (!up) return res.destroy();
      quietDoor(req, res);
      streams.push(res);
    };
    const c = guest({ timing: { retryMs: 20 } });
    await c.join(CODE);
    await until(() => streams.length === 1);
    const says = (frame: unknown) => streams.at(-1)!.write(`data: ${JSON.stringify(frame)}\n\n`);
    const card = { id: "e1", council: { seats: [{ botId: "b1", name: "Atlas" }, { botId: "b2", name: "Juno" }] }, answers: [{ id: "e2", botId: "b1", vote: { pick: "train", decision: "Train", reason: "Faster." } }] };
    const view = () => ({ card: c.room("r1")!.entries.find((entry) => entry.id === "e1")?.card, live: c.room("r1")!.councils });
    says({ kind: "entry", entry: { seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Edward" }, text: "@everyone train or bus?" } });
    says({ kind: "councils", lines: [{ ...card, live: { seats: { b2: "asked" } } }] });
    await until(() => Boolean(view().live));
    expect(view()).toEqual({ card, live: [{ id: "e1", seats: { b2: "asked" } }] });
    up = false;
    streams.at(-1)!.destroy();
    await until(() => !view().live);
    expect(view()).toEqual({ card, live: undefined });
    up = true;
    await until(() => streams.length === 2);
    says({ kind: "councils", lines: [{ id: "e1", council: { seats: [] }, answers: [] }] });
    await until(() => !view().card);
  });

  it("waits for a line's files until the host says they landed, or can't be reached again", async () => {
    const streams: ServerResponse[] = [];
    let up = true;
    route = (req, res) => {
      if (!req.url?.includes("/stream")) return quietDoor(req, res);
      if (!up) return res.destroy();
      quietDoor(req, res);
      streams.push(res);
    };
    const c = guest({ timing: { retryMs: 20 } });
    await c.join(CODE);
    const says = (frame: unknown) => streams.at(-1)!.write(`data: ${JSON.stringify(frame)}\n\n`);
    const author = { kind: "bot", id: "b1", name: "Alpha" };
    const comes = async (seq: number, coming?: true) => {
      says({ kind: "entry", entry: { seq, id: `e${seq}`, at: 1, author, text: "[plan](plan.md)" }, coming });
      await until(() => c.room("r1")!.entries.some((entry) => entry.id === `e${seq}`));
      const landed = vi.fn();
      void c.linksLanded("r1", `e${seq}`).then(landed);
      return landed;
    };
    await until(() => streams.length === 1);
    const [first, second, plain] = [await comes(1, true), await comes(2, true), await comes(3)];
    expect([first, second, plain].map((landed) => landed.mock.calls.length)).toEqual([0, 0, 1]);
    says({ kind: "links", lines: [], coming: ["e2"] });
    await until(() => first.mock.calls.length === 1);
    expect(second).not.toHaveBeenCalled();
    // the next stream still brings it
    streams.at(-1)!.destroy();
    await until(() => streams.length === 2);
    expect(second).not.toHaveBeenCalled();
    up = false;
    streams.at(-1)!.destroy();
    await until(() => second.mock.calls.length === 1);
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
  const entry = (seq: number): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, author: { kind: "host", id: "host", name: "Edward" }, text: `line ${seq}` });
  const urls = (part: string) => seen.filter((row) => row.url.includes(part)).map((row) => row.url);

  it("learns a future kind of line after an update without announcing it again", async () => {
    const poll = { ...entry(2), text: "Lunch? Soup or fish?" };
    const place = { ...poll, text: "A poll was shared.", standIn: true };
    const ordinary = { ...entry(1), text: place.text };
    vi.stubEnv("OMB_APP_VERSION", "1.0.400");
    route = (req, res) => {
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "x-orbit-room-lines": "1" });
        return void res.write(frame({ kind: "state", state: STATE }));
      }
      if (req.url?.includes("ids=")) return reply(res, 200, { entries: [poll] });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 2, entries: [ordinary, place], state: STATE });
      quietDoor(req, res);
    };
    const old = guest();
    await old.join(CODE);
    await until(() => old.room("r1")?.link === "live");
    expect(old.room("r1")?.lastEntry?.text).toBe(place.text);
    old.read("r1", 2);
    old.stop();
    closeJoinedDb();
    const again = guest();
    again.start();
    await until(() => again.room("r1")?.link === "live");
    expect(urls("ids=")).toEqual([]);
    again.stop();
    closeJoinedDb();

    vi.stubEnv("OMB_APP_VERSION", "1.0.401");
    const alert = vi.fn();
    const onLine = vi.fn();
    const updated = guest({ alert, onLine });
    updated.start();
    await expect.poll(() => updated.rooms()[0]?.lastEntry?.text).toBe(poll.text);
    expect(updated.room("r1")).toMatchObject({ entries: [ordinary, poll], unread: 0 });
    expect(urls("ids=")).toEqual(["/room/v1/rooms/r1/snapshot?with=bots&ids=e2"]);
    expect(onLine).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("asks only for stand-ins, ten at a time, and leaves missing or refused lines alone across restarts", async () => {
    const held = Array.from({ length: 26 }, (_, i) => ({ ...entry(i + 1), text: "held", ...(i % 2 ? { standIn: true as const } : {}) }));
    vi.stubEnv("OMB_APP_VERSION", "1.0.400");
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    addJoinedEntries("r1", held, held.length);
    closeJoinedDb();
    const batches: string[][] = [];
    route = (req, res) => {
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "x-orbit-room-lines": "1" });
        return void res.write(frame({ kind: "state", state: STATE }));
      }
      if (!req.url?.includes("/snapshot")) return quietDoor(req, res);
      const ids = new URL(req.url, "https://wink.test").searchParams.get("ids")!.split(",");
      batches.push(ids);
      const lines = ids.map((id) => entry(Number(id.slice(1)))).filter((line) => line.seq !== 26);
      return reply(res, 200, { entries: [...lines.map((line) => {
        if (line.seq === 24) return { ...line, id: "wrong" };
        if (line.seq === 22) return { ...line, standIn: true };
        if (line.seq === 20) return { ...line, author: { ...line.author, id: "other" } };
        if (line.seq === 18) return { ...line, text: null };
        return line;
      }), entry(1)] });
    };
    vi.stubEnv("OMB_APP_VERSION", "1.0.401");
    const c = guest();
    c.start();
    await expect.poll(() => c.room("r1")?.entries[1]?.text).toBe("line 2");
    const expected = held.map((line) => line.standIn && line.seq < 18 ? entry(line.seq) : line);
    expect(c.room("r1")).toMatchObject({ entries: expected, unread: 26 });
    expect(batches.map((ids) => ids.length)).toEqual([10, 3]);
    expect(batches.flat()).toEqual(held.filter((line) => line.standIn).reverse().map((line) => line.id));
    c.stop();
    closeJoinedDb();
    const same = guest();
    same.start();
    await until(() => same.room("r1")?.link === "live");
    expect(same.room("r1")?.entries).toEqual(expected);
    expect(batches).toHaveLength(2);
  });

  it("keeps a refusal through a restart and asks again after the next update", async () => {
    vi.stubEnv("OMB_APP_VERSION", "1.0.400");
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    const place = { ...entry(1), text: "held", standIn: true as const };
    route = (req, res) => {
      if (req.url?.includes("/snapshot")) return urls("/snapshot").length === 1 ? reply(res, 403, {}) : reply(res, 200, { entries: [entry(1)] });
      if (!req.url?.includes("/stream")) return quietDoor(req, res);
      res.writeHead(200, { "content-type": "text/event-stream", "x-orbit-room-lines": "1" });
      res.write(urls("/stream").length === 1 ? frame({ kind: "entry", entry: place }) : frame({ kind: "state", state: STATE }));
    };
    const c = guest();
    c.start();
    await until(() => c.room("r1")?.lastEntry?.text === place.text);
    for (const version of ["1.0.401", "1.0.401", "1.0.402"]) {
      c.stop();
      closeJoinedDb();
      vi.stubEnv("OMB_APP_VERSION", version);
      c.start();
      await until(() => c.room("r1")?.link === "live" && !joinedStandIns("r1", 1).length);
      expect(c.room("r1")?.lastEntry).toEqual(version === "1.0.401" ? place : entry(1));
    }
    expect(urls("/snapshot")).toHaveLength(2);
  });

  it("uses 1.0.357 pages for distant guest lines without taking the rest of the page", async () => {
    const author = { kind: "person" as const, id: "visitor-kim", name: "Kim (guest)" };
    const place = (seq: number) => ({ ...entry(seq), author: { ...author, name: "Guest" }, text: "A guest wrote here. Update Wink to read it.", typed: "" });
    vi.stubEnv("OMB_APP_VERSION", "1.0.356");
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    const normal = { ...entry(2), author, text: place(1).text };
    addJoinedEntries("r1", [place(1), normal, place(303), place(304)], 304);
    route = (req, res) => {
      if (req.url?.includes("/snapshot")) {
        const before = Number(new URL(req.url, "https://wink.test").searchParams.get("before"));
        const entries = (before === 305 ? [302, 303, 304] : [1]).map((seq) => ({ ...entry(seq), author, typed: "" }));
        return reply(res, 200, { head: before - 1, entries, state: STATE });
      }
      quietDoor(req, res);
    };
    vi.stubEnv("OMB_APP_VERSION", "1.0.358");
    const onLine = vi.fn();
    const c = guest({ onLine });
    c.start();
    await expect.poll(() => c.room("r1")?.entries[0]?.text).toBe("line 1");
    expect(c.room("r1")?.entries.map((line) => line.text)).toEqual(["line 1", normal.text, "line 303", "line 304"]);
    expect(urls("/snapshot").map((url) => url.split("?")[1])).toEqual(["with=bots&before=305", "with=bots&before=2"]);
    expect(onLine).not.toHaveBeenCalled();
  });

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

  it("asks for the requests of a gap too long to replay once the newest lines are in, again until they came, and once", async () => {
    let streams = 0;
    let asked = 0;
    let through = 40;
    route = (req, res) => {
      if (req.url?.includes("/missed")) return ++asked === 1 ? reply(res, 503, {}) : reply(res, 200, { requests: [{ entry: entry(asked), bots: ["tb-a"], lines: [entry(1)] }], through: asked === 2 ? 20 : 41 });
      if (req.url?.includes("/snapshot")) return reply(res, 200, streams ? { head: through, entries: [entry(through)], state: STATE } : { head: 1, entries: [entry(1)], state: STATE });
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "x-orbit-missed": "1" });
        res.write(++streams === 1 ? frame({ kind: "reset" }) + frame({ kind: "entry", entry: entry(41) }) : ": hi\n\n");
        return;
      }
      quietDoor(req, res);
    };
    const onLine = vi.fn();
    const onMissed = vi.fn();
    const c = guest({ onLine, onMissed, timing: { retryMs: 20 } });
    await c.join(CODE);
    await until(() => onMissed.mock.calls.length === 2);
    expect(urls("/missed").map((url) => url.split("?")[1])).toEqual(["after=1&through=41", "after=1&through=41", "after=20&through=41"]);
    expect(onMissed.mock.calls.map(([, request]) => [request.entry.seq, request.bots, request.lines.length])).toEqual([[2, ["tb-a"], 1], [3, ["tb-a"], 1]]);
    expect(onLine).not.toHaveBeenCalled();
    expect(c.room("r1")?.entries.map((line) => line.seq)).toEqual([40, 41]);
    expect(c.room("r1")?.unread).toBe(2);
    server.closeAllConnections();
    await until(() => streams === 2 && c.room("r1")?.link === "live");
    expect(asked).toBe(3);
  });

  it("never asks an older host for a gap's requests, and hands on what it sends meanwhile", async () => {
    let streams = 0;
    route = (req, res) => {
      quietDoor(req, res);
      if (req.url?.includes("/stream") && ++streams === 1) res.write(frame({ kind: "reset" }) + frame({ kind: "entry", entry: entry(5) }));
    };
    const onLine = vi.fn();
    const c = guest({ onLine });
    await c.join(CODE);
    await until(() => onLine.mock.calls.length === 1 && urls("/snapshot").length === 2);
    expect(urls("/missed")).toEqual([]);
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

  it("keeps the first line ahead of the next when the host is temporarily busy", async () => {
    const posts: string[] = [];
    route = (req, res, body) => {
      if (!req.url?.endsWith("/send")) return quietDoor(req, res);
      const { text } = JSON.parse(body);
      posts.push(text);
      if (posts.length === 1) return reply(res, 429, { error: "rate-limited" });
      reply(res, 200, { entry: { ...entry(posts.length - 1), text } });
    };
    const c = guest();
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    const first = c.send("r1", "first");
    await c.send("r1", "second");
    expect(await first).toMatchObject({ ok: true, value: null });
    await until(() => !c.room("r1")?.outbox);
    expect(posts).toEqual(["first", "first", "second"]);
  });

  it("queues every send behind a silent host, each waiting its turn", async () => {
    const held: ServerResponse[] = [];
    route = (req, res) => (req.url?.endsWith("/send") ? void held.push(res) : quietDoor(req, res));
    const onChange = vi.fn();
    const c = guest({ onChange });
    await c.join(CODE);
    onChange.mockClear();
    const first = c.send("r1", "m0");
    expect(onChange).toHaveBeenCalledWith("r1");
    const queued = [first, ...Array.from({ length: 20 }, (_, i) => c.send("r1", `m${i + 1}`))];
    await until(() => held.length === 1);
    expect(c.room("r1")?.outbox?.map((line) => line.text)).toEqual(queued.map((_, i) => `m${i}`));
    route = (req, res) => (req.url?.endsWith("/send") ? reply(res, 503, { error: "phone access is off" }) : quietDoor(req, res));
    for (const res of held) reply(res, 503, { error: "phone access is off" });
    await until(() => held.every((res) => res.writableEnded));
    expect((await Promise.all(queued)).every((result) => result.ok && result.value === null)).toBe(true);
    expect(c.room("r1")?.outbox).toHaveLength(21);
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
  const ping = (text: string, roomSeq: number) => [{ chat: "joined:r1", threadId: "joined:r1", room: "Team", name: "Edward", text, roomSeq }];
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
    expect(alert.mock.calls).toEqual([ping("hi", 2)]);
  });

  it("names a guest of the link as the chat does", async () => {
    route = stream([[0, entry(1, { kind: "person", id: "visitor-1", name: "Kim (guest)" }, "The first one, please")]]);
    const alert = vi.fn();
    await guest({ alert, timing: { alertMs: 50 } }).join(CODE);
    await until(() => alert.mock.calls.length === 1);
    expect(alert.mock.calls[0]![0]).toMatchObject({ name: "Kim", guest: true, text: "The first one, please" });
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
    expect(alert.mock.calls).toEqual([ping("second", 2)]);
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
    expect(alert.mock.calls).toEqual([[{ chat: "joined:r1", threadId: "joined:r1", roomSeq: 3, room: "Team", name: "스타줌", text: "Done: Sat 7:30. @Edward @JJ" }]]);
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

  it("shows a guest's line in its windows and rings for it, and gives its bots who and when", async () => {
    const guestLine = { seq: 1, id: "e1", at: 1, author: { kind: "person" as const, id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" }, text: "@Pete qorvex", typed: "" };
    const pinned = { ...STATE, version: 2, notice: { entryId: "e1", by: "Edward", at: 2 } };
    route = stream([[0, `data: ${JSON.stringify({ kind: "entry", entry: guestLine })}\n\n`], [0, `data: ${JSON.stringify({ kind: "state", state: pinned })}\n\n`]]);
    const [onLine, alert] = [vi.fn(), vi.fn()];
    const c = guest({ onLine, alert, timing: { alertMs: 20 } });
    await c.join(CODE);
    await until(() => alert.mock.calls.length === 1 && Boolean(c.room("r1")?.noticeEntry));
    expect(alert.mock.calls[0]![0]).toMatchObject({ name: "Kim", text: "@Pete qorvex" });
    expect(c.room("r1")).toMatchObject({ entries: [guestLine], noticeEntry: guestLine, lastEntry: guestLine });
    expect(c.rooms()[0]!.lastEntry).toEqual(guestLine);
    expect(onLine.mock.calls.map(([, entry]) => entry)).toEqual([{ ...guestLine, author: { ...guestLine.author, name: "Guest" }, text: "" }]);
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
    expect(alert.mock.calls).toEqual([ping("line 60", 60), ping("live", 61)]);
  });
});

describe("deleted files", () => {
  it("opens a file from before this owner PC joined and drops it when another PC deletes it", async () => {
    const me = { id: "p1", name: "Edward", host: true as const };
    const state = { ...STATE, me, removed: [] };
    const file = { id: "f".repeat(24), name: "notes.txt", type: "text/plain", bytes: 5, sha256: "0".repeat(64), sender: "Mina", at: Date.now() };
    const photo = { ...file, id: "p".repeat(24), name: "garden.png", type: "image/png" };
    const list = { files: [file, photo], used: 10, capacity: 1024, error: null };
    saveJoined("r1", HOST, me, KEY, CODE.replace("inv1", "seat_room"));
    setJoinedState("r1", state);
    let stream: ServerResponse;
    let pending: ServerResponse | undefined;
    route = (req, res) => {
      if (req.url?.includes("/stream")) {
        stream = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ kind: "state", state })}\n\n`);
      } else if (req.url?.endsWith("/thumb")) reply(res, 200, { png: Buffer.from("small").toString("base64") });
      else if (req.url?.endsWith("/owner")) {
        if (seen.filter(({ url }) => url.endsWith("/owner")).length === 1) reply(res, 200, list);
        else pending = res;
      } else quietDoor(req, res);
    };
    const c = guest();
    c.start();
    await until(() => c.room("r1")?.link === "live");
    const cached = join(DATA_DIR, "joined-files", "r1", file.id);
    mkdirSync(join(DATA_DIR, "joined-files", "r1"), { recursive: true });
    writeFileSync(cached, "hello");
    expect((await c.file("r1", file.id)).ok).toBe(false);
    expect(await c.ownerAction("r1", { files: true })).toEqual({ ok: true, value: list });
    expect(await c.file("r1", file.id)).toMatchObject({ ok: true, value: { path: cached } });
    expect(await c.thumb("r1", photo.id)).toEqual(Buffer.from("small"));
    const older = c.ownerAction("r1", { files: true });
    await until(() => Boolean(pending));
    stream!.write(`data: ${JSON.stringify({ kind: "deleted", ids: [file.id, photo.id], count: 1 })}\n\n`);
    await until(() => c.room("r1")?.deletedFiles === 1);
    reply(pending!, 200, list);
    await older;
    expect(existsSync(cached)).toBe(false);
    expect(await c.file("r1", file.id)).toMatchObject({ status: 404 });
    expect(await c.thumb("r1", photo.id)).toBeNull();
    expect(seen.some(({ url }) => url.endsWith(file.id))).toBe(false);
  });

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
  const file = { id: "f".repeat(24), name: "plan.pdf", type: "application/pdf", bytes: 5, sha256: "0".repeat(64) };
  const page = { ...file, id: "p".repeat(24), name: "page.html", type: "text/plain" };
  const old = { ...file, id: "o".repeat(24), name: "old.pdf", seq: 1, at: Date.now() - 60_000, sender: "Mina" };
  const held = () => {
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    const author = { kind: "host", id: "host", name: "Edward" } as const;
    addJoinedEntries("r1", [{ seq: 302, id: "last", at: Date.now(), author, text: "", files: [file] }], 302);
    setJoinedLinks("r1", [{ id: "last", links: { "C:/page.html": page, "page.html": page } }]);
  };

  it.each(["guest recovery", "older posts"])("keeps a file deleted when a late page brings it back during %s", async (from) => {
    const line = { id: "e1", seq: 1, at: 1, author: { kind: "person" as const, id: "visitor-kim", name: "Guest" }, text: "A guest wrote here. Update Wink to read it.", typed: "" };
    vi.stubEnv("OMB_APP_VERSION", "1.0.356");
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", STATE);
    if (from === "guest recovery") addJoinedEntries("r1", [line], 1);
    else addJoinedEntries("r1", [{ ...line, id: "e2", seq: 2, text: "Thanks" }], 2);
    vi.stubEnv("OMB_APP_VERSION", "1.0.358");
    let stream: ServerResponse;
    let pending: ServerResponse | undefined;
    route = (req, res) => {
      if (req.url?.includes("/stream")) {
        stream = res;
        res.writeHead(200, { "content-type": "text/event-stream", "x-orbit-room-lines": "1" });
        res.write(`data: ${JSON.stringify({ kind: "state", state: STATE })}\n\n`);
      } else if (req.url?.includes("/snapshot")) pending = res;
      else quietDoor(req, res);
    };
    const c = guest();
    c.start();
    await until(() => c.room("r1")?.link === "live");
    const older = from === "older posts" && c.older("r1", 2);
    await until(() => Boolean(pending));
    stream!.write(`data: ${JSON.stringify({ kind: "deleted", ids: [file.id], count: 1 })}\n\n`);
    await until(() => joinedDeletedCount("r1") === 1);
    reply(pending!, 200, { head: 1, state: STATE, entries: [{ ...line, author: { ...line.author, name: "Kim (guest)" }, text: "plan", files: [file, page] }] });
    await older;
    await until(() => c.room("r1")?.entries[0]?.text === "plan");
    expect(c.media("r1")?.map(each => each.name)).toEqual(["page.html"]);
    expect(joinedFile("r1", file.id)).toBeNull();
  });

  it("asks for older files on the next open if the first list was unavailable", async () => {
    held();
    let reads = 0;
    route = (req, res) => {
      if (req.url?.includes("/media")) return ++reads === 1 ? reply(res, 503, {}) : reply(res, 200, { files: [old] });
      quietDoor(req, res);
    };
    const c = guest();
    c.start();
    await until(() => c.room("r1")?.link === "live");
    const calls = vi.spyOn(c as any, "call");
    expect(c.media("r1")).toHaveLength(2);
    await calls.mock.results[0]!.value;
    expect(reads).toBe(1);
    expect(c.media("r1")).toHaveLength(2);
    await calls.mock.results.at(-1)!.value;
    expect(c.media("r1")?.map(each => each.name)).toEqual(["plan.pdf", "page.html", "old.pdf"]);
  });

  it("lists held files while older posts travel, without making a gap in chat, and forgets a deleted copy", async () => {
    held();
    let stream: ServerResponse;
    route = (req, res) => {
      if (req.url?.includes("/stream")) stream = res;
      if (req.url?.includes("/media")) return reply(res, 200, { files: [old] });
      quietDoor(req, res);
    };
    const c = guest();
    c.start();
    await until(() => c.room("r1")?.link === "live");
    const names = () => c.media("r1")?.map(each => each.name);
    expect(names()).toEqual(["plan.pdf", "page.html"]);
    await until(() => names()?.includes("old.pdf") === true);
    expect(names()).toEqual(["plan.pdf", "page.html", "old.pdf"]);
    expect(seen.filter(row => row.url.includes("/media"))).toMatchObject([{ url: "/room/v1/rooms/r1/media?before=302" }]);
    expect(joinedEntries("r1", 400).map(entry => entry.seq)).toEqual([302]);
    expect(joinedFile("r1", old.id)).toMatchObject(old);
    stream!.write(`data: ${JSON.stringify({ kind: "deleted", ids: [old.id, file.id] })}\n\n`);
    await until(() => names()?.length === 1);
    expect(names()).toEqual(["page.html"]);
    expect(joinedFile("r1", old.id)).toBeNull();
    endJoined("r1", "removed");
    expect(c.media("r1")).toBeNull();
  });

  it("keeps the order of attachments from the same older post", async () => {
    held();
    const next = { ...old, id: "a".repeat(24), name: "second.pdf" };
    route = (req, res) => req.url?.includes("/media") ? reply(res, 200, { files: [old, next] }) : quietDoor(req, res);
    const c = guest();
    c.start();
    await until(() => c.room("r1")?.link === "live");
    await until(() => c.media("r1")?.length === 4);
    expect(c.media("r1")?.slice(-2).map(file => file.name)).toEqual(["old.pdf", "second.pdf"]);
  });

  it("keeps just this PC's files when an older host has no list", async () => {
    held();
    route = quietDoor;
    const c = guest();
    expect(c.media("r1")?.map(each => each.name)).toEqual(["plan.pdf", "page.html"]);
    c.start();
    await until(() => c.room("r1")?.link === "live");
    c.media("r1");
    await until(() => seen.some(row => row.url.includes("/media")));
    expect(c.media("r1")?.map(each => each.name)).toEqual(["plan.pdf", "page.html"]);
  });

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
        res.write(frame({ kind: "entry", entry: { seq: 3, id: "e3", at: 3, author: { kind: "person", ...STATE.me }, text: "@Pete hi" } }) + frame({ kind: "stop" }) + frame({ kind: "stopped", seq: 2, until: 3, by: "p2" }));
        return;
      }
      reply(res, 404, { error: "not found" });
    };
    const onLine = vi.fn();
    const onStop = vi.fn();
    const c = guest({ onLine, onStop });
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => onStop.mock.calls.length === 2);
    expect(c.room("r1")!.entries).toHaveLength(3);
    saveMyRoomBot("r1", "tb-pete", "local");
    await c.botSend("r1", "tb-pete", "@Wink yours");
    expect(onLine.mock.calls.map(([roomId, entry]) => [roomId, entry.id])).toEqual([["r1", "e2"], ["r1", "e3"], ["r1", "e4"]]);
    expect(onStop.mock.calls).toEqual([["r1", undefined, undefined, undefined], ["r1", 2, 3, "p2"]]);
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

  it("hands on an answer's note only once the host took it: now, or after a restart, never for a late refusal", async () => {
    const mine = { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" } as const;
    let answer: (res: ServerResponse) => void = (res) => reply(res, 200, { entry: { seq: 1, id: "e1", at: 1, author: mine, text: "one" } });
    route = (req, res) => req.url?.endsWith("/bot-send") ? answer(res) : quietDoor(req, res);
    const onAnswered = vi.fn((sendId: string, _echo: string) => strikeEcho(sendId));
    const c = guest({ onAnswered });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-pete", "local");
    await c.botSend("r1", "tb-pete", "one", undefined, false, false, "note 1");
    expect(onAnswered.mock.calls.map(([, echo]) => echo)).toEqual(["note 1"]);

    answer = (res) => reply(res, 503, { error: "busy" });
    await c.botSend("r1", "tb-pete", "two", undefined, false, false, "note 2");
    await c.botSend("r1", "tb-pete", "three", undefined, false, false, "note 3");
    c.stop();
    closeJoinedDb();
    expect(onAnswered).toHaveBeenCalledOnce();

    answer = (res) => reply(res, 403, { error: "gone" });
    const settled = () => seen.filter((row) => row.url.endsWith("/bot-send")).map((row) => String(JSON.parse(row.body).text));
    const again = guest({ onAnswered });
    again.start();
    await until(() => !nextBotAnswer("r1"));
    expect(settled().at(-1)).toBe("three");
    expect(onAnswered).toHaveBeenCalledOnce();

    answer = (res) => reply(res, 503, { error: "busy" });
    await again.botSend("r1", "tb-pete", "four", undefined, false, false, "note 4");
    again.stop();
    answer = (res) => reply(res, 200, { entry: { seq: 2, id: "e2", at: 2, author: mine, text: "four" } });
    guest({ onAnswered }).start();
    await until(() => !nextBotAnswer("r1"));
    expect(onAnswered.mock.calls.map(([, echo]) => echo)).toEqual(["note 1", "note 4"]);
  });

  it("keeps a taken answer's note until it is written, sends later answers meanwhile, and leaves nothing behind", async () => {
    let seq = 0;
    route = (req, res) => req.url?.endsWith("/bot-send") ? reply(res, 200, { entry: { seq: ++seq, id: `e${seq}`, at: seq, author: { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" }, text: "said" } }) : quietDoor(req, res);
    const told: string[] = [];
    let full = true;
    const onAnswered = (sendId: string, echo: string) => {
      if (full) return;
      told.push(echo);
      strikeEcho(sendId);
    };
    const c = guest({ onAnswered });
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-pete", "local");
    expect((await c.botSend("r1", "tb-pete", "one", undefined, false, false, "note 1")).ok).toBe(true);
    expect((await c.botSend("r1", "tb-pete", "two", undefined, false, false, "note 2")).ok).toBe(true);
    expect([seq, nextBotAnswer("r1"), takenEchoes().map((row) => row.echo)]).toEqual([2, undefined, ["note 1", "note 2"]]);
    c.stop();
    closeJoinedDb();
    full = false;
    const again = guest({ onAnswered });
    again.start();
    expect(told).toEqual(["note 1", "note 2"]);
    again.stop();
    guest({ onAnswered }).start();
    expect([told.length, takenEchoes()]).toEqual([2, []]);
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
    await joinedRoute("POST", "/api/joined/rooms/r1/entries/e1/reactions", c, async () => ({ emoji: "😂", on: false }));
    expect(JSON.parse(seen.findLast((row) => row.url === "/room/v1/rooms/r1/react")!.body)).toMatchObject({ on: false });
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
    roomPhotoRoute("GET", `/api/room-photos/r1/${personId}`, new URLSearchParams({ v }), async () => ({}), { joined: c, avatar: () => undefined, hostChanged: () => {}, bot: () => null, botChanged: () => {} });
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
    expect(seen.filter((call) => call.url.endsWith("/photo")).at(-1)).toMatchObject({ method: "POST", url: "/room/v1/rooms/r1/photo", body: JSON.stringify({ portrait: PORTRAIT }) });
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

  it("shows a host bot's photo from this PC's own address, asks the host for it once, and follows a change", async () => {
    const NBS = { id: "h-nbs", name: "NBS", color: "blue", mascotStyle: "icon-11" };
    const WITH_BOT = { ...STATE, version: 2, bots: [{ ...NBS, photo: V }, { id: "h-wink", name: "Wink", color: "purple" }] };
    route = (req, res) => {
      if (req.url === "/room/v1/join") return reply(res, 200, { roomId: "r1", person: { id: "p1", name: "Mina" }, key: KEY });
      if (req.url?.includes("/snapshot")) return reply(res, 200, { head: 0, entries: [], state: WITH_BOT });
      if (req.url?.includes("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return void res.write(`data: ${JSON.stringify({ kind: "state", state: WITH_BOT })}\n\n`);
      }
      if (req.url === "/room/v1/rooms/r1/photos/h-nbs") return reply(res, 200, { portrait: PORTRAIT });
      reply(res, 404, { error: "not found" });
    };
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => joinedRoom("r1")?.state?.bots.length === 2);
    const shown = { ...NBS, portrait: `/api/room-photos/r1/h-nbs?v=${V}` };
    expect(c.room("r1")?.state?.bots).toEqual([shown, { id: "h-wink", name: "Wink", color: "purple" }]);
    expect(c.rooms()[0]?.state?.bots[0]).toEqual(shown);
    const image = Buffer.from(PORTRAIT.split(",")[1]!, "base64");
    for (let n = 0; n < 2; n++) expect(await photoRoute(c, "h-nbs")).toEqual({ status: 200, image });
    expect(await photoRoute(c, "h-wink")).toMatchObject({ status: 404 });
    expect(seen.filter((call) => call.url.includes("/photos/"))).toHaveLength(1);
    expect(setJoinedState("r1", { ...WITH_BOT, version: 3, bots: [NBS] })).toBe(true);
    expect(c.room("r1")?.state?.bots).toEqual([NBS]);
    expect(await photoRoute(c, "h-nbs")).toMatchObject({ status: 404 });
  });

  it("takes a host bot's photo at the version it already holds after an update from an older build", () => {
    const bot = { id: "h-nbs", name: "NBS", color: "blue" };
    saveJoined("r1", HOST, STATE.me, KEY);
    setJoinedState("r1", { ...STATE, bots: [bot] });
    expect(setJoinedState("r1", { ...STATE, bots: [{ ...bot, photo: V }] })).toBe(true);
    expect(setJoinedState("r1", { ...STATE, bots: [{ ...bot, photo: V }] })).toBe(false);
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
    expect(seen.filter((call) => call.url.endsWith("/bot-model")).at(-1)).toMatchObject({ method: "POST", url: "/room/v1/rooms/r1/bot-model", body: JSON.stringify({ id: "tb-pete", model: SOL }) });
    // a bad label never leaves, and nobody else's bot is sent
    expect(await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-pete/model", c, async () => ({ model: { kind: "codex", label: "mina@example.com" } }))).toMatchObject({ status: 400 });
    expect(await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-ivy/model", c, async () => ({ model: SOL }))).toMatchObject({ status: 404 });
    expect(seen.filter((call) => call.url.endsWith("/bot-model"))).toHaveLength(1);
    // no model clears it
    await joinedRoute("POST", "/api/joined/rooms/r1/bots/tb-pete/model", c, async () => ({}));
    expect(seen.filter((call) => call.url.endsWith("/bot-model")).at(-1)?.body).toBe(JSON.stringify({ id: "tb-pete" }));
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

describe("the lines the host makes of an answer", () => {
  const posted = (id: string, text: string) => ({ entry: { seq: Number(id.slice(1)), id, at: 1, author: { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" }, text } });
  const joined = async () => {
    const c = guest();
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-pete", "local");
    saveMyRoomBot("r1", "tb-mia", "local-mia");
    return c;
  };
  const answer = (c: GuestClient, bot: string, text: string) => {
    let lines: PostedLines = [];
    const sent = c.botSend("r1", bot, text, undefined, undefined, false, undefined, (posted) => (lines = posted));
    // known before the line goes out
    expect(lines).toHaveLength(1);
    return { sent, line: lines[0]! };
  };

  it("reach each answer when a second one waits behind the first, and none when the host refuses it", async () => {
    let release = () => {};
    let seq = 0;
    route = (req, res, body) => {
      if (!req.url?.endsWith("/bot-send")) return quietDoor(req, res);
      const { text } = JSON.parse(body);
      if (text === "no") return reply(res, 400, { error: "no" });
      const take = () => reply(res, 200, posted(`e${++seq}`, text));
      if (text === "first") release = take;
      else take();
    };
    const c = await joined();
    const [first, second, refused] = [answer(c, "tb-pete", "first"), answer(c, "tb-mia", "second"), answer(c, "tb-mia", "no")];
    expect(await second.sent).toEqual({ ok: true, value: null });
    await until(() => seen.some((call) => call.url.endsWith("/bot-send")));
    release();
    expect((await first.line)?.id).toBe("e1");
    expect((await second.line)?.id).toBe("e2");
    expect(await refused.line).toBeUndefined();
  });

  it.each([["", true], [", also on a host from before it names the bots a long answer tags", false]] as const)("knows every line of its own bot's long answer as one it sent%s, and none whose tags the host changed", async (_host, names) => {
    let seq = 0;
    route = (req, res, body) => {
      if (names && req.url?.includes("/stream")) res.setHeader("x-orbit-missed", "1");
      if (!req.url?.endsWith("/bot-send")) return quietDoor(req, res);
      const { text, typed } = JSON.parse(body);
      reply(res, 200, { entry: { seq: ++seq, id: `e${seq}`, at: seq, author: { kind: "bot", id: "tb-pete", name: "Pete", owner: "p1" }, text, ...(names ? { typed } : {}) } });
    };
    const c = guest();
    await c.join(CODE);
    await until(() => c.room("r1")?.link === "live");
    setJoinedState("r1", { ...STATE, version: 2, teamBots: [{ id: "tb-pete", name: "Pete", color: "", owner: "p1" }, { id: "tb-ada", name: "Ada", color: "", owner: "p1" }] });
    saveMyRoomBot("r1", "tb-pete", "local-pete");
    await c.botSend("r1", "tb-pete", `${"word ".repeat(4_500)}\n@Ada check it`);
    const lines = joinedEntries("r1", 10);
    expect(lines.map((line) => line.typed)).toEqual(names ? ["", "@Ada"] : [undefined, undefined]);
    expect(lines.map((line) => sentLine("r1", line) !== null)).toEqual([true, true]);
    if (names) expect(sentLine("r1", { ...lines[1]!, typed: "@Pete" })).toBeNull();
  });

  const told = () => seen.filter((call) => /bot-send|remove$/.test(call.url)).map((call) => {
    const { text, replyToId, askEnd, askWhy } = JSON.parse(call.body);
    return text === undefined ? "removed" : { text, replyToId, askEnd, askWhy };
  });
  const takes = (req: IncomingMessage, res: ServerResponse, body: string) => {
    if (/bot-send/.test(req.url ?? "")) return reply(res, 200, posted("e9", JSON.parse(body).text));
    if (/remove$/.test(req.url ?? "")) return reply(res, 200, { ok: true });
    quietDoor(req, res);
  };

  it("end a question its owner said no to, with nobody named; a yes says nothing", async () => {
    route = takes;
    const c = await joined();
    setJoinedState("r1", { ...STATE, teamBots: [{ id: "tb-pete", name: "Pete", color: "blue", owner: STATE.me.id }] });
    addJoinedEntries("r1", [{ seq: 1, id: "e1", at: 1, text: "@Pete first?", author: { kind: "host", id: "host", name: "Edward" } }], 1);
    for (const answer of ["allow", "deny"]) {
      expect(told()).toEqual([]);
      holdMyBotAsk("r1", "tb-pete", "host", "e1");
      expect((await c.answerOwnerAsk("r1", c.room("r1")!.ownerAsks![0]!.id, answer)).ok).toBe(true);
    }
    await until(() => told().length > 0);
    expect(told()).toEqual([{ text: "Cancelled.", replyToId: "e1", askEnd: "cancelled", askWhy: undefined }]);
  });

  it("reach the host before the bot its owner takes out leaves, also behind one on its way", async () => {
    let release = () => {};
    route = (req, res, body) => {
      if (!body.includes("first")) return takes(req, res, body);
      release = () => takes(req, res, body);
    };
    client = guest({ onRemoveBot: async (roomId, id) => void client!.botSend(roomId, id, "last", "e1", true, undefined, undefined, undefined, undefined, { askEnd: "failed" }) });
    const c = client;
    expect((await c.join(CODE)).ok).toBe(true);
    await until(() => c.room("r1")?.link === "live");
    saveMyRoomBot("r1", "tb-pete", "local");
    void c.botSend("r1", "tb-pete", "first");
    await until(() => told().length === 1);
    const removed = c.removeBot("r1", "tb-pete");
    release();
    expect((await removed).ok).toBe(true);
    expect(told().map((each) => (each === "removed" ? each : each.text))).toEqual(["first", "last", "removed"]);
  });

  it.each([
    ["its bot is taken out of the group", (c: GuestClient) => c.removeBot("r1", "tb-pete")],
    ["this PC leaves the group", (c: GuestClient) => c.leave("r1")],
  ])("end with nothing when %s before the host took it", async (_name, go) => {
    route = (req, res) => {
      if (req.url?.endsWith("/bot-send")) return reply(res, 503, { error: "busy" });
      if (req.method === "POST" && /leave|remove/.test(req.url ?? "") || req.method === "DELETE") return reply(res, 200, { ok: true });
      quietDoor(req, res);
    };
    const c = await joined();
    const { sent, line } = answer(c, "tb-pete", "waits");
    await sent;
    await go(c);
    expect(await line).toBeUndefined();
  });
});
