import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { VISITOR_LINK_RE, type VisitorLinkView } from "../../shared/visitors.ts";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeRoomsDb } from "./db.ts";
import { closeInvitesDb } from "./invites.ts";
import { guestLinkRoute } from "./visitor-routes.ts";
import { addVisitor, visitorByKey, visitorsSince } from "./visitors.ts";

const HOST = "abcdefghijklmnop.wink.test";

let store: Store;
let relay: string | null;
let working: boolean;

const close = () => {
  closeInvitesDb();
  closeRoomsDb();
};

beforeEach(() => {
  close();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  relay = HOST;
  working = false;
});
afterEach(close);

const crew = () => store.createGroup("Crew", [store.createBot().id]);

async function ask(method: string, path: string, botCaller = false) {
  const res = { writeHead: vi.fn(), end: vi.fn() };
  const handled = await guestLinkRoute(res as unknown as ServerResponse, method, path, { store, hostName: () => "Edward", relayHost: () => relay, groupIsWorking: () => working, botCaller });
  return handled ? { status: res.writeHead.mock.calls[0]![0] as number, body: JSON.parse(res.end.mock.calls[0]![0]) as VisitorLinkView & { error?: string } } : null;
}

const OFF = { status: 200, body: { on: false, guests: [] } };

it("shares a group with its first link and hands the same link out again", async () => {
  const group = crew();
  expect(await ask("GET", `/api/rooms/${group.id}/guest-link`)).toEqual(OFF);
  expect(store.group(group.id)!.hosted).toBeUndefined();
  const made = await ask("POST", `/api/rooms/${group.id}/guest-link`);
  const { roomId } = store.group(group.id)!.hosted!;
  expect(made).toEqual({ status: 200, body: { on: true, open: true, url: expect.any(String), madeAt: expect.any(Number), guests: [] } });
  const [address, secret] = made!.body.url!.split("#");
  expect(address).toBe(`https://${HOST}/guest`);
  expect(secret).toMatch(VISITOR_LINK_RE);
  for (const method of ["GET", "POST"]) expect(await ask(method, `/api/rooms/${roomId}/guest-link`)).toEqual(made);
});

it("puts one guest out, takes nobody new by the old link, and ends it", async () => {
  const group = crew();
  await ask("POST", `/api/rooms/${group.id}/guest-link`);
  const { roomId } = store.group(group.id)!.hosted!;
  const path = `/api/rooms/${roomId}/guest-link`;
  const kim = addVisitor(roomId, "Kim");
  const lee = addVisitor(roomId, "Lee");
  const both = await ask("GET", path);
  expect(both!.body.guests).toEqual([kim, lee].map(({ visitor }) => ({ id: visitor.id, name: visitor.name, joinedAt: visitor.joinedAt, lastAt: visitor.lastAt, here: false })));
  expect(JSON.stringify(both)).not.toContain(kim.key);
  const out = await ask("DELETE", `${path}/${kim.visitor.id}`);
  expect(out!.body).toMatchObject({ on: true, open: false, guests: [{ name: "Lee" }] });
  expect(out!.body.url).toBeUndefined();
  expect([visitorByKey(kim.key), visitorByKey(lee.key)?.name]).toEqual([null, "Lee"]);
  expect(await ask("DELETE", `${path}/${kim.visitor.id}`)).toEqual(out);
  const next = await ask("POST", path);
  expect(next!.body).toMatchObject({ on: true, open: true, guests: [{ name: "Lee" }] });
  expect(await ask("DELETE", path)).toEqual(OFF);
  expect([visitorsSince(roomId), visitorByKey(lee.key)]).toEqual([undefined, null]);
  expect(await ask("DELETE", path)).toEqual(OFF);
});

it("refuses a bot, a chat of two bots, other groups and other methods", async () => {
  const group = crew();
  const pair = store.createGroup("Two", group.memberIds, true);
  for (const method of ["GET", "POST", "DELETE"]) {
    expect((await ask(method, `/api/rooms/${group.id}/guest-link`, true))!.status).toBe(403);
    expect((await ask(method, `/api/rooms/${pair.id}/guest-link`))!.status).toBe(404);
    expect((await ask(method, "/api/rooms/nobody/guest-link"))!.status).toBe(404);
  }
  expect((await ask("PUT", `/api/rooms/${group.id}/guest-link`))!.status).toBe(404);
  expect((await ask("POST", `/api/rooms/${group.id}/guest-link/visitor-${"a".repeat(22)}`))!.status).toBe(404);
  expect(await ask("GET", `/api/rooms/${group.id}/files`)).toBeNull();
  expect(store.group(group.id)!.hosted).toBeUndefined();
});

it("says why a group cannot be shared now", async () => {
  const group = crew();
  relay = null;
  expect(await ask("POST", `/api/rooms/${group.id}/guest-link`)).toEqual({ status: 409, body: { error: "phone access is off" } });
  relay = HOST;
  working = true;
  expect((await ask("POST", `/api/rooms/${group.id}/guest-link`))!.status).toBe(409);
  expect(store.group(group.id)!.hosted).toBeUndefined();
});

it("stands before the room files in the server, with the bot's key looked at", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");
  const at = index.indexOf("await guestLinkRoute(");
  expect(at).toBeGreaterThan(0);
  expect(at).toBeLessThan(index.indexOf("await hostFileRoute("));
  expect(index.slice(at, index.indexOf("\n", at))).toContain("botCaller: Boolean(commsCallers.resolve(req.headers.authorization))");
});
