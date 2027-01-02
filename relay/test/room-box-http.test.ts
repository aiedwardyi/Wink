import { randomBytes, sign } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { afterEach, expect, it } from "vitest";
import type { BoxAction } from "../../shared/room-box.ts";
import { makePc, openControl, startRelay, ticketFor, type Harness, type Pc } from "./fixtures.ts";

let h: Harness;
afterEach(async () => h?.close());

const key = () => randomBytes(32).toString("base64url");
const box = key();
const home = makePc();
const writer = makePc();
const devices = [home, writer].map(({ pk }) => ({
  pk, seat: key(), owner: pk === home.pk, seal: `v1.${key()}.${key().slice(0, 16)}.${key()}`,
}));
const initial = { kind: "roster", version: 1, devices, data: key(), admin: key() } as const;

function send(pc: Pc, action: BoxAction, ticket?: string): Promise<IncomingMessage> {
  const host = `relay.${h.base}`;
  const payload = Buffer.from(`wink-room-box-v1\n${box}\n${pc.pk}\n${JSON.stringify(action)}`);
  const sig = sign(null, payload, pc.privateKey).toString("base64url");
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port: h.port, servername: host, ca: h.ca.certPem, agent: false,
      method: "POST", path: "/v1/room-box", headers: { host, "content-type": "application/json" },
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ request: { box, pk: pc.pk, action, sig }, ticket }));
  });
}

async function post(pc: Pc, action: BoxAction, ticket?: string) {
  const res = await send(pc, action, ticket);
  let text = "";
  for await (const chunk of res) text += chunk;
  return { status: res.statusCode, body: JSON.parse(text) };
}

it("requires a ticket for the signer at creation and uses the original PC's presence", async () => {
  h = await startRelay();
  expect((await post(home, initial)).status).toBe(403);
  expect((await post(home, initial, ticketFor(writer, h.operator))).status).toBe(403);
  expect((await post(home, initial, ticketFor(home, h.operator))).status).toBe(200);
  const ctl = await openControl(h, home);
  expect((await post(writer, { kind: "read" })).body.online).toBe(true);
  expect((await post(writer, { kind: "post", version: 1, id: key(), data: key() })).status).toBe(409);
  ctl.socket.destroy();
});

it("wakes a reader on connect and write, skips acks and closes on removal", async () => {
  h = await startRelay();
  expect((await post(home, initial, ticketFor(home, h.operator))).status).toBe(200);
  const stream = await send(writer, { kind: "watch" });
  expect(stream.statusCode).toBe(200);
  const changes = stream.setEncoding("utf8")[Symbol.asyncIterator]();
  expect((await changes.next()).value).toBe("1\n");
  const line = { kind: "post", version: 1, id: key(), data: key() } as const;
  expect(await post(writer, line)).toEqual({ status: 200, body: { seq: 1 } });
  expect((await changes.next()).value).toBe("1\n");
  expect((await post(home, { kind: "read" })).body.lines[0].request.action).toEqual(line);
  expect((await post(writer, { kind: "ack", through: 1 })).status).toBe(200);
  expect((await post(home, { ...initial, version: 2, devices: devices.slice(0, 1) })).status).toBe(200);
  expect((await changes.next()).done).toBe(true);
  expect((await post(writer, { kind: "read" })).status).toBe(403);
  expect(h.logs.join("\n")).not.toContain(line.data);
});
