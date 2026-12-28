import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createDeviceDirectory } from "./device-directory.ts";
import { createDevicePicker } from "./device-status.ts";

const base = "link.invalid";
const label = (key: string) => key.repeat(16);
const host = (key: string) => label(key) + "." + base;
const here = { host: host("a"), deviceId: "local" };
const entries = ["c", "a", "b"].map(key => ({ label: label(key), name: key }));

function fixture(request: typeof fetch) {
  let time = 0;
  let sub: string | null = "one";
  let reset = () => {};
  const changed = vi.fn();
  const token = (id: string | null) => "e." + Buffer.from(JSON.stringify({ sub: id, iat: Date.now() / 1000 })).toString("base64url") + ".s";
  const account = {
    owner: () => sub ? { sub } : null,
    idToken: () => token(sub),
    freshIdToken: async () => null,
    onSession(fn: () => void) { reset = fn; },
  };
  const read = createDeviceDirectory(base, account, changed, request, () => time);
  return { read, changed, advance(ms: number) { time += ms; }, switchTo(id: string | null) { sub = id; reset(); } };
}

it("keeps the routing label out of Devices while the directory lacks a name", async () => {
  const { read } = fixture(async () => Response.json([{ label: label("a"), name: "" }, { label: label("b"), name: label("b") }]));
  const local = { ...here, name: "Studio" };
  read([], [], local);
  await setImmediate();
  expect(read([], [], local).map(({ name, host }) => [name, host])).toEqual([["Studio", host("a")], ["Wink", host("b")]]);
});

it("adds only missing labels in name order and recognizes this PC before its record arrives", async () => {
  const request = vi.fn(async () => Response.json([...entries, entries[0], { label: "../other", name: "x" }]));
  const { read, changed } = fixture(request);
  const known = { deviceId: "saved", name: "b", host: "b.net.ts.net", current: false, offline: false, lastSeen: 0 };
  const listed = [{ ...known, relayHost: host("b") }];
  expect(read([known], listed, here)).toEqual([known]);
  read([], [], here);
  await setImmediate();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("https://relay.link.invalid/v1/pcs", expect.objectContaining({
    redirect: "error", headers: { authorization: expect.stringMatching(/^Bearer /) },
  }));
  expect(changed).toHaveBeenCalledOnce();
  expect(read([known], listed, here)).toEqual([
    expect.objectContaining({ deviceId: here.deviceId, host: here.host, current: true, directory: true }),
    known,
    expect.objectContaining({ host: host("c"), current: false, offline: false, directory: true }),
  ]);
});

it("refreshes an empty directory when this PC finishes connecting after sign-in", async () => {
  const request = vi.fn(async () => Response.json(entries)).mockResolvedValueOnce(Response.json([]));
  const { read, changed, advance } = fixture(request);
  read([], [], here);
  await setImmediate();
  expect(read([], [], here)).toEqual([]);
  advance(10_000);
  read.connected(here.host);
  read.connected(here.host);
  expect(changed).toHaveBeenCalledOnce();
  read([], [], here);
  await setImmediate();
  expect(read([], [], here).map(row => row.name)).toEqual(["a", "b", "c"]);
  expect(request).toHaveBeenCalledTimes(2);
});

it("drops late replies across sign-ins and never requests a directory while signed out", async () => {
  let complete!: (response: Response) => void;
  const request = vi.fn(async () => new Promise<Response>(resolve => { complete = resolve; }));
  const { read, switchTo } = fixture(request);
  read([], [], here);
  await setImmediate();
  const old = complete;
  switchTo("two");
  read([], [], here);
  await setImmediate();
  complete(Response.json([entries[0]]));
  await setImmediate();
  old(Response.json(entries));
  await setImmediate();
  expect(read([], [], here).map(row => row.name)).toEqual(["c"]);
  switchTo(null);
  expect(read([], [], here)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps the same rows and order immediately and silently on a desktop refusal", async () => {
  const request = vi.fn(async () => new Response(null, { status: 403 }));
  const { read, changed } = fixture(request);
  const saved = [
    { deviceId: "z", name: "z", host: host("b"), current: false, offline: true, lastSeen: 0 },
    { deviceId: "a", name: "a", host: host("a"), current: true, offline: false, lastSeen: 1 },
  ];
  const before = structuredClone(saved);
  expect(read(saved, saved, here)).toBe(saved);
  await setImmediate();
  expect(read(saved, saved, here)).toBe(saved);
  expect(saved).toEqual(before);
  expect(changed).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

it("finds a later arrival on demand and never overlaps directory requests", async () => {
  let finish!: (response: Response) => void;
  const request = vi.fn(async () => new Promise<Response>(resolve => { finish = resolve; }));
  const { read, advance } = fixture(request);
  read([], [], here);
  await setImmediate();
  finish(Response.json([entries[1]]));
  await setImmediate();
  advance(9_999);
  read.connected(here.host);
  expect(read([], [], here).map(row => row.name)).toEqual(["a"]);
  await setImmediate();
  expect(request).toHaveBeenCalledOnce();
  advance(1);
  await setImmediate();
  expect(request).toHaveBeenCalledOnce();
  read([], [], here);
  await setImmediate();
  expect(request).toHaveBeenCalledTimes(2);
  advance(10_000);
  read([], [], here);
  await setImmediate();
  expect(request).toHaveBeenCalledTimes(2);
  finish(Response.json(entries));
  await setImmediate();
  expect(read([], [], here).map(row => row.name)).toEqual(["a", "b", "c"]);
  advance(60_000);
  await setImmediate();
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([429, 503, "offline", "invalid"] as const)("keeps the same account's PCs after %s until sign-out", async failure => {
  const request = vi.fn(async () => {
    if (failure === "offline") throw new Error("offline");
    if (failure === "invalid") return Response.json({});
    return new Response(null, { status: failure });
  }).mockResolvedValueOnce(Response.json(entries));
  const { read, advance, changed, switchTo } = fixture(request);
  read([], [], here);
  await setImmediate();
  advance(10_000);
  read([], [], here);
  await setImmediate();
  expect(request).toHaveBeenCalledTimes(2);
  expect(read([], [], here).map(row => row.name)).toEqual(["a", "b", "c"]);
  expect(changed).toHaveBeenCalledOnce();
  switchTo(null);
  expect(read([], [], here)).toEqual([]);
  expect(changed).toHaveBeenLastCalledWith(true);
});

it.each([429, 503, 200])("uses a newer live PC list over a stale record and a %s status reply", async code => {
  const { read, advance, switchTo } = fixture(async () => Response.json([entries[2]]));
  let time = 0;
  const pick = createDevicePicker(async () => Response.json({ online: false }, { status: code }), () => time);
  const saved = [{ deviceId: "work", name: "Work", host: "work.net.ts.net", relayHost: host("b"), current: false, offline: true, lastSeen: 0 }];
  const phone = () => read(pick(saved, base, base, Date.now(), false, undefined, true, read.onlineAt), saved, here);
  pick(saved, base, base, Date.now(), false);
  await setImmediate();
  advance(1);
  time++;
  expect(phone()[0].offline).toBe(true);
  await setImmediate();
  expect(phone()).toEqual([expect.objectContaining({ deviceId: "work", name: "Work", host: host("b"), offline: false, checking: false })]);
  expect(pick(saved, base, base, Date.now(), false)[0].offline).toBe(true);
  switchTo("other");
  expect(phone()[0].offline).toBe(true);
});

it.each(["list", "status"])("keeps Work online while the next %s is pending", async pending => {
  const { read, advance } = fixture(async () => Response.json([entries[2]]));
  let time = 0;
  const pick = createDevicePicker(async () => time ? new Promise<Response>(() => {}) : Response.json({ online: false }), () => time);
  const saved = [{ deviceId: "work", name: "Work", host: host("b"), relayHost: host("b"), current: false, offline: true, lastSeen: 0 }];
  const phone = (ms: number) => {
    advance(ms - time);
    time = ms;
    return read(pick(saved, base, base, Date.now(), false, undefined, true, read.onlineAt), saved, here)[0];
  };
  pick(saved, base, base, Date.now(), false);
  await setImmediate();
  phone(1);
  await setImmediate();
  expect(phone(2).offline).toBe(false);
  const refreshing = phone(10_001);
  await setImmediate();
  expect((pending === "list" ? refreshing : phone(15_000)).offline).toBe(false);
});

it("a live list cannot undo a newer offline reply or keep a PC online through a failed refresh", async () => {
  const { read, advance } = fixture(vi.fn(async () => Response.json({}, { status: 503 })).mockResolvedValueOnce(Response.json([entries[2]])));
  const saved = [{ deviceId: "work", name: "Work", host: host("b"), relayHost: host("b"), current: false, offline: true, lastSeen: 0 }];
  read([], saved, here);
  await setImmediate();
  const pick = createDevicePicker(async () => Response.json({ online: false }), () => 1);
  const phone = () => pick(saved, base, base, Date.now(), false, undefined, true, read.onlineAt)[0];
  expect(phone().offline).toBe(false);
  await setImmediate();
  expect(phone().offline).toBe(true);
  advance(10_000);
  read([], saved, here);
  await setImmediate();
  expect(read.onlineAt(host("b"))).toBeUndefined();
});
