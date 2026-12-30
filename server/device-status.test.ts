import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { Hub } from "../relay/src/hub.ts";
import { DEFAULT_LIMITS } from "../relay/src/limits.ts";
import { silentLogger } from "../relay/src/log.ts";
import { createDevicePresence } from "./device-presence.ts";
import { createDevicePicker } from "./device-status.ts";
import { DEVICE_STALE_MS, type DeviceListItem } from "./device-sync.ts";
import { sliceBetween } from "./testing/source-slice.ts";

const base = "link.invalid";
const label = (key: string) => key.repeat(16);
const pc = (key: string, extra: Partial<DeviceListItem> = {}): DeviceListItem => {
  const host = label(key) + "." + base;
  return { deviceId: key, name: key, host, relayHost: host, current: false, offline: false, lastSeen: Date.now(), ...extra };
};

it.each(["direct", "relay"])("lets a pending %s status refresh decide a removal", async route => {
  let time = 0, answer!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(resolve => { answer = resolve; }));
  const REMOTE_HOST = "a.example.ts.net", relayHost = label("b") + "." + base;
  const listed = [{ deviceId: "work", name: "Work", host: route === "direct" ? "b.example.ts.net" : relayHost,
    relayHost: route === "relay" ? relayHost : undefined, current: false, offline: true, checking: false, lastSeen: Date.now() - 7_200_000 }];
  const devicePresence = createDevicePresence(request, () => time), pickDevices = createDevicePicker(request, () => time);
  const check = () => pickDevices(devicePresence(listed, REMOTE_HOST), null, base, Date.now(), true, i => devicePresence.answered(listed[i]!))[0]!;
  const publishDeviceRecord = vi.fn(() => null);
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const routeBody = sliceBetween(source, 'if (method === "DELETE" && path.startsWith("/api/devices/"))', 'if (method === "PUT" && path === "/api/devices/name")', "device removal");
  const remove = () => runInNewContext(stripTypeScriptTypes("(async () => {" + routeBody + "})()"), {
    credentials: { bearerOk: true }, isLoopbackHost: () => true, req: { headers: {} }, method: "DELETE", path: "/api/devices/work",
    syncedDevices: () => listed, REMOTE_HOST, devicePresence, remoteRetry: { status: () => ({}) }, pickDevices, teamRelayBase: () => base,
    googleEnv: {}, directoryDevices: {}, publishDeviceRecord, liveSync: { recheck() {} }, json: (_: unknown, status: number) => status, res: {},
  });
  check();
  answer(Response.json({ online: false }));
  await setImmediate();
  expect(check().offline).toBe(true);
  const removeDuringRefresh = async (online: boolean) => {
    time += 16_000;
    check();
    const status = remove();
    answer(Response.json({ online, app: online ? "openmausbot" : undefined }));
    return { status: await status, removals: publishDeviceRecord.mock.calls.length };
  };
  expect(await removeDuringRefresh(true)).toEqual({ status: 409, removals: 0 });
  expect(await removeDuringRefresh(false)).toEqual({ status: 200, removals: 1 });
  expect(request).toHaveBeenCalledTimes(3);
});

const REMOTE_HOST = "a.example.ts.net";
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const routeBody = sliceBetween(source, 'if (method === "DELETE" && path.startsWith("/api/devices/"))', 'if (method === "PUT" && path === "/api/devices/name")', "device removal");

function offlinePc(lasts: number) {
  let time = 0;
  let open: { at: number; fail(error: Error): void }[] = [];
  const request = vi.fn(() => new Promise<Response>((_, fail) => { open.push({ at: time + lasts, fail }); }));
  const listed = [{ deviceId: "work", name: "Work", host: "b.example.ts.net", current: false, offline: true, checking: false, lastSeen: Date.now() - 7_200_000 }];
  const devicePresence = createDevicePresence(request as typeof fetch, () => time), pickDevices = createDevicePicker(request as typeof fetch, () => time);
  return {
    poll: () => pickDevices(devicePresence(listed, REMOTE_HOST), null, base, Date.now(), true, i => devicePresence.answered(listed[i]!))[0]!,
    remove: (): Promise<number> => runInNewContext(stripTypeScriptTypes("(async () => {" + routeBody + "})()"), {
      credentials: { bearerOk: true }, isLoopbackHost: () => true, req: { headers: {} }, method: "DELETE", path: "/api/devices/work",
      syncedDevices: () => listed, REMOTE_HOST, devicePresence, remoteRetry: { status: () => ({}) }, pickDevices, teamRelayBase: () => base,
      googleEnv: {}, directoryDevices: {}, publishDeviceRecord: () => null, liveSync: { recheck() {} }, json: (_: unknown, status: number) => status, res: {},
    }),
    async pass(ms: number) {
      for (const end = time + ms; time < end;) {
        time += 100;
        const due = open.filter(item => item.at <= time);
        open = open.filter(item => item.at > time);
        for (const item of due) item.fail(new Error("timeout"));
        await setImmediate();
      }
    },
  };
}

it.each([["runs into the time-out", 1_500], ["fails at once", 100]] as const)("removes a PC that is off at any moment while the list is open, its check %s", async (_name, lasts) => {
  const refused: number[] = [];
  let clicks = 0;
  for (let click = 6_000; click < 12_000; click += 100) {
    const d = offlinePc(lasts);
    for (let t = 0; t < click; t += 100) {
      if (t % 1_000 === 0) d.poll();
      await d.pass(100);
    }
    clicks++;
    const status = d.remove();
    await d.pass(lasts);
    if (await status !== 200) refused.push(click);
  }
  expect(refused.length + " of " + clicks + " clicks refused").toBe("0 of " + clicks + " clicks refused");
});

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
