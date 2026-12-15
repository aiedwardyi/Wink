import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { Hub } from "../relay/src/hub.ts";
import { DEFAULT_LIMITS } from "../relay/src/limits.ts";
import { silentLogger } from "../relay/src/log.ts";
import { createDevicePresence } from "./device-presence.ts";
import { createDevicePicker } from "./device-status.ts";
import { DEVICE_STALE_MS, type DeviceListItem } from "./device-sync.ts";

const base = "link.invalid";
const label = (key: string) => key.repeat(16);
const pc = (key: string, extra: Partial<DeviceListItem> = {}): DeviceListItem => {
  const host = label(key) + "." + base;
  return { deviceId: key, name: key, host, relayHost: host, current: false, offline: false, lastSeen: Date.now(), ...extra };
};

it.each([true, false])("shows live peers and one offline PC despite a stale or unfinished copy (remote %s)", async (remote) => {
  const hub = new Hub({ limits: DEFAULT_LIMITS, log: silentLogger });
  for (const key of ["a", "b", "d"]) {
    hub.setAccount(hub.register(label(key), { close() {}, notice() {}, want() {}, poked() {} }), "first", key);
  }
  const request = vi.fn(async (url: string) => Response.json(hub.status(new URL(url).pathname.split("/").at(-1)!)));
  const pick = createDevicePicker(request as typeof fetch);
  const rows = ["a", "b", "c", "d"].map(key => {
    const current = key === (remote ? "a" : "d");
    const offline = remote && key >= "c";
    return pc(key, { current, offline, checking: !remote && !current, lastSeen: Date.now() - (offline ? DEVICE_STALE_MS + 1 : 0) });
  });
  const read = () => pick(rows, remote ? base : null, base, Date.now(), !remote);
  expect(read().map(row => row.offline)).toEqual(rows.map(row => row.offline));
  read();
  await setImmediate();
  expect(read().map(row => [row.name, row.offline, row.checking])).toEqual([
    ["a", false, false], ["b", false, false], ["c", true, false], ["d", false, false],
  ]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledWith("https://relay.link.invalid/v1/status/" + label("c"), {
    redirect: "error", credentials: "omit", signal: expect.any(AbortSignal),
  });
});

it.each(["limit", "error", "pending", "invalid"])("bounds Checking and keeps record freshness on %s", async problem => {
  let time = 0;
  const request = vi.fn(async () => {
    if (problem === "limit") return Response.json({ online: true }, { status: 429 });
    if (problem === "error") throw new Error("offline");
    if (problem === "pending") return new Promise<Response>(() => {});
    return Response.json({ online: "false" });
  });
  const pick = createDevicePicker(request, () => time);
  const rows = [pc("a", { checking: true, lastSeen: 0 }), pc("b", { checking: true })];
  const read = () => pick(rows, null, base, Date.now(), true);
  read();
  await setImmediate();
  time = 5_000;
  expect(read().map(row => [row.checking, row.offline])).toEqual([[false, true], [false, false]]);
  expect(request).toHaveBeenCalledTimes(2);
});

it("never asks about a host outside the configured base or derives a label from a direct address", async () => {
  const request = vi.fn();
  const pick = createDevicePicker(request);
  const rows = [pc("a", { relayHost: label("a") + ".other.invalid" }), pc("b", { relayHost: undefined })];
  pick(rows, null, base, Date.now(), true);
  pick([pc("c")], null, null, Date.now(), true);
  expect(request).not.toHaveBeenCalled();
});

it("shares in-flight checks across both windows and gives unread labels the next slots", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const request = vi.fn(async () => {
    await gate;
    return Response.json({ online: true });
  });
  const pick = createDevicePicker(request);
  const rows = [..."abcdef"].map(key => pc(key));
  pick(rows, null, base, Date.now(), true);
  pick(rows, base, base, Date.now(), false);
  expect(request).toHaveBeenCalledTimes(4);
  release();
  await setImmediate();
  expect(request).toHaveBeenCalledTimes(4);
  pick(rows, base, base, Date.now(), false);
  expect(request).toHaveBeenCalledTimes(6);
});

it.each([false, true])("holds Remove during a status refresh without flickering the list (online %s)", async online => {
  let time = 0;
  const request = vi.fn(async () => Response.json({ online: time > 0 && online }));
  const pick = createDevicePicker(request, () => time);
  const row = pc("a", { offline: true, lastSeen: 0 });
  const read = (poll = true) => pick([row], null, base, Date.now(), true, undefined, poll)[0];
  const removable = () => {
    const item = read(false);
    return item.offline && !item.checking;
  };
  read();
  await setImmediate();
  expect(removable()).toBe(true);
  time = 15_001;
  if (online) Object.assign(row, { offline: false, lastSeen: Date.now() });
  expect(read()).toMatchObject({ offline: true, checking: false });
  expect(removable()).toBe(false);
  expect(read()).toMatchObject({ offline: true, checking: false });
  await setImmediate();
  expect(removable()).toBe(!online);
  expect(request).toHaveBeenCalledTimes(2);
});

it("prefers a live direct route and opens through the link when that route stops answering", async () => {
  let time = 0;
  let online = false;
  const request = vi.fn(async () => Response.json({ online }));
  const pick = createDevicePicker(request, () => time);
  const presence = createDevicePresence(async () => Response.json(time ? {} : { app: "openmausbot" }), () => time);
  const peer = pc("a", { host: "a.net.ts.net", lastSeen: 0, offline: true });
  const read = () => pick(presence([peer], "b.net.ts.net"), null, base, Date.now(), true, () => presence.answered(peer))[0];
  read();
  await setImmediate();
  expect(read()).toMatchObject({ host: peer.host, offline: false });
  time = 14_999;
  read();
  await setImmediate();
  expect(read().offline).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
  online = true;
  time = 15_000;
  read();
  await setImmediate();
  expect(read()).toMatchObject({ host: peer.relayHost, offline: false, checking: false });
  expect(request).toHaveBeenCalledTimes(2);
});
