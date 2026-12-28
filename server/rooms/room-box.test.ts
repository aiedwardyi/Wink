import { createServer } from "node:https";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { signBox, verifyBox, type BoxRequest, type BoxView } from "../../shared/room-box.ts";
import { loadOrCreateIdentity } from "../phone-relay/store.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { countRows } from "../testing/count-rows.ts";
import { createFixtureHome } from "../testing/test-home.ts";
import { boxClaim, boxId, boxLineId, boxTransport, RoomBox, type BoxTransport } from "./room-box.ts";
import { seatKey } from "./seat-key.ts";

const room = "private-room";
const admin = { barred: ["barred-person"], joined: [], removed: [], invites: { hidden: "invite-hash" } };
const line = { sendId: "first-message-1234", text: "private question", mentionIds: ["my-bot"] };
const boxes = new Set<RoomBox>();

afterEach(() => {
  for (const box of boxes) box.close();
  boxes.clear();
});

function pc(id: string, owner: boolean) {
  const dir = createFixtureHome("room-box-");
  const identity = loadOrCreateIdentity(dir);
  const member = { id, owner, name: `name-${id}`, pk: identity.pk, seat: seatKey(dir) };
  return { dir, identity, member };
}

function group() {
  const home = pc("host", true);
  const laptop = pc("laptop", true);
  const guest = pc("guest", false);
  const members = [home.member, laptop.member, guest.member];
  const view: BoxView = { rosters: [], lines: [], claims: [], head: 0, online: false };
  const sent: BoxRequest[] = [];
  const wire: BoxTransport = {
    async call(request) {
      expect(verifyBox(request)).toBe(true);
      expect(request.box).toBe(boxId(home.identity.pk, room));
      sent.push(request);
      switch (request.action.kind) {
        case "roster": view.rosters.push(request as BoxView["rosters"][number]); break;
        case "post":
          view.lines.push({ seq: ++view.head, at: 123, request: request as BoxView["lines"][number]["request"] });
          return { status: 200, body: { seq: view.head } };
        case "read": return { status: 200, body: structuredClone(view) };
        case "claim": view.claims.push(request as BoxView["claims"][number]); break;
      }
      return { status: 200, body: {} };
    },
    watch() {},
  };
  function open(who: typeof home) {
    const box = new RoomBox(who.dir, who.identity, room, home.identity.pk, wire);
    boxes.add(box);
    return box;
  }
  return { home, laptop, guest, members, view, sent, wire, open };
}

it("seals the roster, owner records and lines, and reads in relay order across a key change", async () => {
  const { home, laptop, guest, members, view, sent, open } = group();
  const a = open(home);
  const b = open(laptop);
  const c = open(guest);
  expect(await a.update(members, admin, "ticket")).toBe(200);
  expect(await c.refresh()).toBe(200);
  expect(c.members).toEqual(members);
  expect(c.admin).toBeUndefined();
  expect(await c.post(line)).toBe(200);
  expect(await b.refresh()).toBe(200);
  expect(b.admin).toEqual(admin);
  expect(await b.update(members.slice(0, 2), admin)).toBe(200);
  expect(await b.post({ ...line, text: "after removal" })).toBe(200);
  view.lines.reverse();
  expect(await a.refresh()).toBe(200);
  expect(a.version).toBe(2);
  expect(a.lines.map((entry) => entry.line.text)).toEqual([line.text, "after removal"]);
  expect(a.lines[0]).toMatchObject({ id: boxLineId(room, "guest", line.sendId), member: guest.member, seq: 1, at: 123 });
  expect(view.rosters[1]!.action.devices.map((d) => d.pk)).not.toContain(guest.identity.pk);
  expect(await c.refresh()).toBe(403);
  expect(c.lines.map((l) => l.line.text)).not.toContain("after removal");
  for (const word of [room, "name-guest", "invite-hash", "barred-person", line.sendId, line.text, "my-bot", "after removal"]) {
    expect(JSON.stringify(sent)).not.toContain(word);
  }
});

it("keeps the exact signed send across a full box and restart, and remembers the final receipt", async () => {
  const { home, guest, members, open, wire, sent } = group();
  await open(home).update(members, admin);
  const writer = open(guest);
  await writer.refresh();
  const call = wire.call;
  wire.call = async (request) => {
    sent.push(request);
    return { status: 507, body: {} };
  };
  expect(await writer.post(line)).toBe(507);
  const pending = sent.at(-1);
  writer.close();
  boxes.delete(writer);
  wire.call = call;
  const back = open(guest);
  expect(await back.post({ ...line, text: "changed" })).toBe(409);
  expect(await back.post(line)).toBe(200);
  expect(sent.at(-1)).toEqual(pending);
  await back.refresh();
  expect(await back.ack(1)).toBe(200);
  back.close();
  boxes.delete(back);
  const saved = open(guest);
  expect(saved.lines[0]?.line).toEqual(line);
  saved.forget(saved.lines[0]!.id);
  expect(saved.blocked(line.sendId)).toBe(true);
  expect(await saved.post(line)).toBe(409);
  await saved.refresh();
  expect(saved.lines).toEqual([]);
});

it("keeps a late signed owner claim when the original line is no longer in a read", async () => {
  const { home, guest, laptop, members, view, open } = group();
  const a = open(home);
  const b = open(laptop);
  const c = open(guest);
  await a.update(members, admin);
  await c.refresh();
  await c.post(line);
  await a.refresh();
  await b.refresh();
  const id = a.lines[0]!.id;
  expect(await c.claim(id, "my-bot")).toBe(false);
  expect(await b.claim(id, "my-bot")).toBe(true);
  const answer = { sendId: "answer-to-first-line", text: "answer", botId: "my-bot", replyToId: id };
  expect(await c.post(answer)).toBe(403);
  expect(await b.post(answer)).toBe(200);
  view.lines.shift();
  await a.refresh();
  expect(a.lines[0]!.claimed).toEqual([boxClaim(id, answer.botId)]);
  expect(a.lines[1]!.line).toEqual(answer);
  a.close();
  boxes.delete(a);
  expect(open(home).lines[0]!.claimed).toEqual([boxClaim(id, answer.botId)]);
});

it("ignores a forged author and a changed ciphertext without dropping good lines", async () => {
  const { home, guest, members, view, open } = group();
  const a = open(home);
  const c = open(guest);
  await a.update(members, admin);
  await c.refresh();
  expect(await c.post({ ...line, fileIds: ["secret.jpg"] } as typeof line)).toBe(400);
  await c.post(line);
  const [good] = view.lines;
  const action = good!.request.action;
  const forged = signBox(guest.identity.privateKey, good!.request.box, { ...action, id: boxLineId(room, "host", line.sendId) });
  view.lines.unshift({ ...good!, request: forged }, { ...good!, request: { ...good!.request, action: { ...action, data: action.data.slice(4) } } });
  await a.refresh();
  expect(a.lines).toMatchObject([{ member: guest.member, line }]);
});

it("rejects a self-appointed owner, a replaced seat and a rollback", async () => {
  const { home, laptop, guest, members, view, open } = group();
  const a = open(home);
  const b = open(laptop);
  await a.update(members, admin);
  await b.refresh();
  expect(await b.update([...members.slice(0, 2), { ...guest.member, owner: true }], admin)).toBe(403);
  expect(await b.update([{ ...home.member, seat: guest.member.seat }, ...members.slice(1)], admin)).not.toBe(200);
  await a.update(members.slice(0, 2), admin);
  const second = view.rosters[1]!;
  view.rosters[1] = signBox(guest.identity.privateKey, second.box, second.action);
  expect(await b.refresh()).not.toBe(200);
  expect(b.version).toBe(1);
  view.rosters[1] = second;
  expect(await b.refresh()).toBe(200);
  view.rosters.pop();
  expect(await b.refresh()).not.toBe(200);
  expect(b.version).toBe(2);
});

it("leaves an older relay alone after a 404", async () => {
  const { home, open, wire } = group();
  const a = open(home);
  wire.call = async () => ({ status: 404, body: "not found" });
  expect(await a.refresh()).toBe(404);
  expect(a.version).toBe(0);
  expect(a.lines).toEqual([]);
});

it("requires the advertised recipient key to match this PC's own key on first read", async () => {
  const { home, guest, members, view, open } = group();
  await open(home).update(members, admin);
  const first = view.rosters[0]!;
  const devices = first.action.devices.map((d) => d.pk === guest.identity.pk ? { ...d, seat: pc("other", false).member.seat } : d);
  view.rosters[0] = signBox(home.identity.privateKey, first.box, { ...first.action, devices });
  const reader = open(guest);
  expect(await reader.refresh()).toBe(403);
  expect(reader.version).toBe(0);
});

it("releases a refused line for editing but keeps an uncertain or accepted send", async () => {
  const { home, guest, members, open, wire, sent } = group();
  await open(home).update(members, admin);
  const writer = open(guest);
  await writer.refresh();
  let status = 507;
  wire.call = async (request) => {
    sent.push(request);
    return { status, body: {} };
  };
  expect(await writer.post(line)).toBe(507);
  expect(writer.blocked(line.sendId)).toBe(false);
  writer.abandon(line.sendId);
  expect(writer.pending).toEqual([]);
  const changed = { ...line, text: "edited" };
  for (status of [0, 503, 200]) {
    expect(await writer.post(changed)).toBe(status);
    writer.abandon(line.sendId);
    expect(writer.blocked(line.sendId)).toBe(true);
    expect(writer.pending).toEqual(status === 200 ? [] : [changed]);
    expect(await writer.post(line)).toBe(409);
  }
  expect(sent.slice(-3)).toEqual(Array(3).fill(sent.at(-1)));
});

it("retains a claimed reply through a lost response, key change and restart", async () => {
  const { home, laptop, guest, members, open, wire, sent } = group();
  const a = open(home);
  const b = open(laptop);
  const c = open(guest);
  await a.update(members, admin);
  await c.refresh();
  await c.post(line);
  await b.refresh();
  const replyToId = b.lines[0]!.id;
  const answer = { sendId: "reply-to-the-question", botId: "my-bot", text: "answer", replyToId };
  expect(await b.claim(replyToId, answer.botId)).toBe(true);
  const call = wire.call;
  wire.call = async (request) => {
    sent.push(request);
    return { status: 503, body: null };
  };
  expect(await b.post(answer)).toBe(503);
  const pending = sent.at(-1);
  b.close();
  wire.call = call;
  await a.update(members.slice(0, 2), admin);
  const back = open(laptop);
  await back.refresh();
  expect(await back.claim(replyToId, answer.botId)).toBe(false);
  expect(back.pending).toEqual([answer]);
  wire.call = async (request) => {
    sent.push(request);
    return { status: 409, body: {} };
  };
  expect(await back.post(answer)).toBe(409);
  expect(sent.at(-1)).toEqual(pending);
  wire.call = call;
  expect(await back.post(answer)).toBe(200);
  expect(sent.at(-1)?.action).toMatchObject({ version: 2, id: boxLineId(room, "laptop", answer.sendId) });
  expect(back.pending).toEqual([]);
  await a.refresh();
  expect(a.lines.at(-1)?.line).toEqual(answer);
});

it("sends no receipt and advances no state when the local store cannot write", async () => {
  const { home, guest, members, open, sent } = group();
  const a = open(home);
  const b = open(guest);
  await a.update(members, admin);
  await a.post(line);
  const file = join(guest.dir, `room-box-${boxId(home.identity.pk, room)}.db`);
  const blocked = new DatabaseSync(file);
  try {
    blocked.exec("BEGIN IMMEDIATE");
    expect(await b.refresh()).toBe(507);
    expect(b.version).toBe(0);
    expect(b.lines).toEqual([]);
    expect(sent.some((r) => r.action.kind === "ack")).toBe(false);
  } finally {
    blocked.close();
  }
  expect(await b.refresh()).toBe(200);
  expect(b.lines[0]?.line).toEqual(line);
});

it("reports the watch ending once and accepts a plain 404 from an older relay", async () => {
  const host = "relay.wink.test";
  const ca = await TestCa.create();
  const { keyPem, certPem } = await ca.issue(host);
  const seen: BoxRequest[] = [];
  const server = createServer({ key: keyPem, cert: certPem }, (req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => body += chunk.toString("utf8"));
    req.on("end", () => {
      const { request } = JSON.parse(body);
      seen.push(request);
      if (request.action.kind === "watch") res.end("1\n");
      else res.writeHead(404).end("no box");
    });
  });
  const home = pc("host", true);
  const wire = boxTransport(host, { ca: ca.certPem, lookup: loopbackLookup, port: await listenLocal(server) });
  const box = new RoomBox(home.dir, home.identity, room, home.identity.pk, wire);
  boxes.add(box);
  const controller = new AbortController();
  const events: string[] = [];
  try {
    await new Promise<void>((done) => box.watch(() => events.push("changed"), controller.signal, () => {
      events.push("closed");
      done();
    }));
    expect(await box.refresh()).toBe(404);
    expect(events).toEqual(["changed", "closed"]);
    expect(seen.map((r) => r.action.kind)).toEqual(["watch", "read"]);
    expect(seen.every(verifyBox)).toBe(true);
  } finally {
    controller.abort();
    await new Promise((resolve) => server.close(resolve));
  }
});

it("preserves an uncertain direct send without starting the bot twice", async () => {
  const { home, laptop, guest, members, open, sent } = group();
  await open(home).update(members, admin);
  const writer = open(guest);
  await writer.refresh();
  expect(await writer.post({ ...line, attempted: true })).toBe(200);
  const owner = open(laptop);
  await owner.refresh();
  const original = owner.lines[0]!;
  expect(original.line.attempted).toBe(true);
  expect(await owner.claim(original.id, "my-bot")).toBe(false);
  expect(sent.some((r) => r.action.kind === "claim")).toBe(false);
});

it("parses only the new or changed line, and follows claims and deletions", () => {
  const guest = pc("guest", false);
  const wire: BoxTransport = { call: async () => ({ status: 503, body: {} }), watch() {} };
  const box = new RoomBox(guest.dir, guest.identity, room, guest.identity.pk, wire);
  boxes.add(box);
  const db = box["db"];
  const body = (seq: number, text: string) => JSON.stringify({
    seq, at: 1000 + seq, id: `line-${seq}`, version: 1,
    member: { id: "guest", name: "name-guest", pk: guest.identity.pk, seat: guest.member.seat, owner: false },
    line: { sendId: `send-${seq}`, text },
  });
  const insert = db.prepare("INSERT INTO lines (id, seq, body) VALUES (?, ?, ?)");
  db.exec("BEGIN");
  for (let i = 1; i <= 3000; i++) insert.run(`line-${i}`, i, body(i, `text-${i}`));
  db.exec("COMMIT");
  expect(box.lines).toHaveLength(3000);
  const parses = vi.spyOn(JSON, "parse");
  try {
    expect(box.lines).toHaveLength(3000);
    expect(parses).not.toHaveBeenCalled();
    insert.run("line-3001", 3001, body(3001, "text-3001"));
    const reads = countRows();
    const grown = box.lines;
    expect(reads.rows).toBeLessThan(10);
    expect(parses).toHaveBeenCalledTimes(1);
    expect(grown).toHaveLength(3001);
    expect(grown[0]?.line.text).toBe("text-1");
    expect(grown.at(-1)?.line.text).toBe("text-3001");
    parses.mockClear();
    db.prepare("UPDATE lines SET body = ? WHERE id = ?").run(body(7, "text-SEVEN"), "line-7");
    const changed = box.lines;
    expect(parses).toHaveBeenCalledTimes(1);
    expect(changed[6]?.line.text).toBe("text-SEVEN");
    expect(changed.map((l) => l.seq)).toEqual(grown.map((l) => l.seq));
    parses.mockClear();
    changed[6]!.line.text = "local change";
    changed[6]!.member.name = "renamed";
    expect(box.lines[6]).toMatchObject({ line: { text: "text-SEVEN" }, member: { name: "name-guest" } });
    const claim = boxClaim("line-9", "my-bot");
    db.prepare("INSERT INTO claims VALUES (?, ?, ?)").run(claim, "line-9", guest.identity.pk);
    expect(box.lines[8]?.claimed).toEqual([claim]);
    expect(parses).not.toHaveBeenCalled();
    box.forget("line-9");
    const shrunk = box.lines;
    expect(shrunk).toHaveLength(3000);
    expect(shrunk.some((l) => l.id === "line-9")).toBe(false);
    db.prepare("DELETE FROM lines WHERE id = ?").run("line-1");
    expect(box.lines[0]?.id).toBe("line-2");
    expect(parses).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
