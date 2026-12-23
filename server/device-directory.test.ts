import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createDeviceDirectory } from "./device-directory.ts";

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
