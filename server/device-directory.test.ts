import { mkdtempSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { createDeviceDirectory } from "./device-directory.ts";
import { DEVICE_STALE_MS, listDevices, pickerDevices, viewerDevices, writeDeviceRecord, type DeviceRecord } from "./device-sync.ts";
import { drivePathHash, encodeDrivePath } from "./drive-mirror.ts";
import { GoogleAccount } from "./google-account.ts";
import { PhoneDevices } from "./phone-devices.ts";
import { FakeDrive } from "./testing/fake-drive.ts";

const time = 1_800_000_000_000;
const base = "relay.test";
const pc = (deviceId: string, name: string, label: string): DeviceRecord => ({
  deviceId, name, host: `${deviceId}.test.ts.net`, relayHost: `${label.repeat(16)}.${base}`, lastSeen: time,
});
const here = pc("laptop", "Laptop", "a");
const target = pc("studio", "Studio", "b");
const other = pc("work", "Work", "c");
const temp = () => mkdtempSync(join(homedir(), "directory-"));
const session = (sub: string) => ({ sub, refreshToken: sub, email: "" });

function legacy(drive: FakeDrive, device: DeviceRecord) {
  const path = `devices/${device.deviceId}.json`;
  return drive.add(encodeDrivePath(path), { ph: drivePathHash(path) }, Buffer.from(JSON.stringify(device)), [drive.root().id]);
}

function client(drive: FakeDrive, self = { ...here }, dataDir = temp(), second = new FakeDrive()) {
  let now = time;
  const account = new GoogleAccount({ id: "test", secret: "test" }, null, {
    fetch: async (_url, init) => Response.json({ access_token: new URLSearchParams(String(init?.body)).get("refresh_token"), expires_in: 3600 }),
  });
  const changed = vi.fn();
  const uploaded = vi.fn();
  const directory = createDeviceDirectory({
    account, dataDir, self: () => self, now: () => now, changed, uploaded,
    fetch: (input, init) => (new Headers(init?.headers).get("authorization") === "Bearer first" ? drive : second).fetch(input, init),
  });
  const devices = (folder: string | null = null) => listDevices(folder, self.deviceId, now, undefined, undefined, undefined, directory.read());
  const names = () => devices().map((device) => device.name);
  const signIn = (sub = "first") => {
    account.setSession(session(sub));
    return directory.refresh();
  };
  return { account, dataDir, directory, changed, uploaded, devices, names, signIn, advance: (ms: number) => { now += ms; } };
}

it("publishes, renames and discovers a relay-only PC without either client joining chat sync", async () => {
  const drive = new FakeDrive();
  const studio = { ...target, host: target.relayHost!, loadKey: "unused", chatSync: 2 as const };
  const publisher = client(drive, studio);
  const laptop = client(drive, { ...here, host: "", relayHost: undefined });
  await publisher.signIn();
  await laptop.signIn();
  expect(laptop.names()).toEqual(["Laptop", "Studio"]);
  expect(drive.uploads).toHaveLength(2);
  expect(JSON.parse(drive.uploads[0].bytes.toString())).toEqual({
    deviceId: studio.deviceId, name: "Studio", host: studio.host, relayHost: studio.host, lastSeen: time, removed: {},
  });
  const id = drive.uploads[0].id;
  studio.name = "5090";
  publisher.advance(1);
  await publisher.directory.refresh(true);
  await laptop.directory.refresh();
  expect(drive.uploads.filter(upload => upload.id === id)).toHaveLength(2);
  expect(publisher.uploaded).toHaveBeenCalledTimes(2);
  expect(laptop.uploaded).toHaveBeenCalledOnce();
  expect(laptop.names()).toEqual(["5090", "Laptop"]);
  expect(laptop.devices().find((device) => !device.current)).toMatchObject({ host: studio.host, checking: false, offline: false });
});

it("refreshes a closed picker on the next cycle, including PCs with no route, renames and missed heartbeats", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const drive = new FakeDrive();
  const laptop = client(drive, { ...here, host: "", relayHost: undefined });
  const studio = { ...target, host: "", relayHost: undefined };
  const peer = client(drive, studio);
  const stop = laptop.directory.start();
  try {
    await laptop.signIn();
    expect(laptop.names()).toEqual(["Laptop"]);
    await peer.signIn();
    expect(peer.names()).toEqual(["Laptop", "Studio"]);
    const cycle = async (elapsed = 30_000) => {
      laptop.advance(elapsed);
      peer.advance(elapsed);
      await vi.advanceTimersByTimeAsync(30_000);
    };
    await cycle();
    expect(laptop.devices().find(row => !row.current)).toMatchObject({ name: "Studio", host: "", offline: false });
    studio.name = "Workshop";
    await peer.directory.refresh(true);
    await cycle();
    expect(laptop.names()).toEqual(peer.names());
    laptop.changed.mockClear();
    await cycle(DEVICE_STALE_MS + 1);
    expect(laptop.changed).toHaveBeenCalledWith(false);
    expect(laptop.devices().find(row => !row.current)).toMatchObject({ name: "Workshop", offline: true });
    await peer.directory.refresh(true);
    await cycle();
    expect(laptop.devices().find(row => !row.current)?.offline).toBe(false);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("reconciles simultaneous first sign-ins when Drive initially returns two roots", async () => {
  const drive = new FakeDrive();
  const laptop = client(drive);
  const peer = client(drive, target);
  await Promise.all([laptop.signIn(), peer.signIn()]);
  await peer.directory.refresh();
  await laptop.directory.refresh();
  expect(laptop.names()).toEqual(["Laptop", "Studio"]);
  expect(peer.names()).toEqual(laptop.names());
});

it("relists after a peer joins during an in-flight download", async () => {
  const drive = new FakeDrive();
  const laptop = client(drive);
  await laptop.signIn();
  const peer = legacy(drive, target);
  drive.onDownload = file => {
    if (file.id !== peer.id) return;
    legacy(drive, other);
    laptop.directory.poked();
  };
  await laptop.directory.refresh();
  expect(laptop.names()).toEqual(["Laptop", "Studio", "Work"]);
});

it("coalesces windows, pages device files and keeps same-named PCs distinct", async () => {
  const drive = new FakeDrive();
  drive.pageSize = 1;
  legacy(drive, target);
  legacy(drive, { ...other, name: target.name });
  legacy(drive, { ...target, deviceId: "previous", name: "Old", lastSeen: time - 1 });
  const laptop = client(drive);
  const first = laptop.signIn();
  expect(laptop.directory.refresh()).toBe(first);
  await first;
  expect(laptop.names()).toEqual(["Laptop", "Studio", "Studio"]);
  expect(drive.calls.filter(({ url }) => url.searchParams.get("q")?.includes("winkRoot"))).toHaveLength(1);
  expect(drive.downloads).toHaveLength(3);
  expect(laptop.changed).toHaveBeenCalledWith(true);
  expect(laptop.changed).toHaveBeenCalledWith(false);
  const calls = drive.calls.length;
  laptop.directory.read();
  laptop.directory.read();
  expect(drive.calls).toHaveLength(calls);
});

it("uses newer records, keeps rename and removal across a partial mirror, then permits a fresh heartbeat", async () => {
  const drive = new FakeDrive();
  const peer = legacy(drive, { ...target, lastSeen: time - DEVICE_STALE_MS - 1 });
  const laptop = client(drive);
  const folder = temp();
  writeDeviceRecord(folder, { ...target, name: "Older" }, time - DEVICE_STALE_MS - 2);
  await laptop.signIn();
  expect(laptop.devices(folder).find((row) => !row.current)).toMatchObject({ name: "Studio", offline: true });
  expect(laptop.directory.remove(target.deviceId, time)).toBe(true);
  await laptop.directory.refresh();
  expect(laptop.devices(folder).map((row) => row.name)).toEqual(["Laptop"]);
  const work = client(drive, other);
  await work.signIn();
  expect(work.names()).toEqual(["Laptop", "Work"]);
  drive.edit(peer.id, Buffer.from(JSON.stringify({ ...target, name: "Renamed", lastSeen: time + 1 })));
  await laptop.directory.refresh();
  expect(laptop.devices(folder).find((row) => !row.current)).toMatchObject({ name: "Renamed", offline: false });
  writeDeviceRecord(folder, { ...here, removed: { studio: time + 2 } }, time + 2);
  expect(laptop.devices(folder).map((row) => row.name)).toEqual(["Laptop", "Work"]);
});

it("restores only the current owner's offline snapshot and keeps it during a failed read", async () => {
  const drive = new FakeDrive();
  legacy(drive, target);
  const first = client(drive);
  await first.signIn();
  const cache = readFileSync(join(first.dataDir, "device-directory.json"), "utf8");
  expect(cache).not.toContain("first");
  const resumed = client(drive, here, first.dataDir);
  expect(resumed.names()).toEqual([]);
  drive.responses.push(new Error("offline"));
  resumed.advance(DEVICE_STALE_MS + 1);
  await resumed.signIn();
  expect(resumed.devices().find((pc) => !pc.current)).toMatchObject({ name: "Studio", offline: true });
  resumed.account.setSession(null);
  expect(resumed.names()).toEqual([]);
  await resumed.signIn("second");
  expect(resumed.names()).toEqual(["Laptop"]);
});

it.each(["second", null])("discards an old download and pending publication after switching to %s", async (next) => {
  const first = new FakeDrive();
  const second = new FakeDrive();
  legacy(first, target);
  legacy(second, other);
  let started!: () => void;
  let release!: () => void;
  const downloading = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  first.onDownload = () => { started(); return held; };
  const laptop = client(first, here, temp(), second);
  const slow = laptop.signIn();
  await downloading;
  if (next) await laptop.signIn(next);
  else laptop.account.setSession(null);
  const expected = next ? ["Laptop", "Work"] : [];
  expect(laptop.names()).toEqual(expected);
  release();
  await slow;
  expect(laptop.names()).toEqual(expected);
  expect(first.uploads).toHaveLength(0);
  expect(second.uploads).toHaveLength(next ? 1 : 0);
});

it("holds a good row across a partial read and drops it after a confirmed deletion", async () => {
  const drive = new FakeDrive();
  const peer = legacy(drive, target);
  const laptop = client(drive);
  await laptop.signIn();
  drive.edit(peer.id, Buffer.from(JSON.stringify({ ...target, name: "Renamed" })));
  drive.onDownload = (file) => { if (file.id === peer.id) throw new Error("offline"); };
  await laptop.directory.refresh();
  expect(laptop.names()).toEqual(["Laptop", "Studio"]);
  drive.onDownload = undefined;
  await laptop.directory.refresh();
  expect(laptop.names()).toEqual(["Laptop", "Renamed"]);
  drive.trash(peer.id);
  await laptop.directory.refresh();
  expect(laptop.names()).toEqual(["Laptop"]);
});

it("keeps the latest registered name at equal timestamps without trusting a display name as identity", async () => {
  const drive = new FakeDrive();
  legacy(drive, target);
  const studio = client(drive, { ...target, name: "Renamed" });
  await studio.signIn();
  const laptop = client(drive);
  await laptop.signIn();
  expect(laptop.names()).toEqual(["Laptop", "Renamed"]);
});

it("refuses shared, foreign, malformed, mismatched, oversized and public-web records", async () => {
  const drive = new FakeDrive();
  const add = (id: string) => legacy(drive, pc(id, id, "d"));
  drive.records.get(add("shared").id)!.file.shared = true;
  drive.records.get(add("foreign").id)!.file.ownedByMe = false;
  drive.records.get(add("untagged").id)!.file.appProperties = {};
  drive.edit(add("broken").id, Buffer.from("{"));
  drive.edit(add("mismatch").id, Buffer.from(JSON.stringify(target)));
  drive.edit(add("large").id, Buffer.alloc(32 * 1024));
  legacy(drive, { ...target, host: "external.test", relayHost: undefined });
  const laptop = client(drive);
  await laptop.signIn();
  expect(laptop.names()).toEqual(["Laptop"]);
  drive.records.get(drive.root().id)!.file.shared = true;
  await laptop.directory.refresh(true);
  expect(drive.uploads).toHaveLength(1);
});

it("never serves a code pair or former owner the account list, including load polls", async () => {
  const drive = new FakeDrive();
  legacy(drive, target);
  const laptop = client(drive);
  await laptop.signIn();
  const phones = new PhoneDevices(temp());
  const google = phones.admit("Browser", "google", "first");
  const code = phones.admit("Browser", "code");
  if (!google.ok || !code.ok) throw new Error("Fixture admission failed");
  const list = vi.fn((owner: boolean) => owner ? laptop.devices() : []);
  const view = (phoneId: string, relay = true) => pickerDevices(viewerDevices({
    phoneId, relay, local: false, list, owner: (id) => phones.owner(id, laptop.account.owner()?.sub),
  }), relay ? base : null, base, time);
  expect(view(code.phone.id)).toEqual([]);
  expect(list).toHaveBeenLastCalledWith(false);
  expect(view(google.phone.id).map((item) => item.host)).toEqual([here.relayHost, target.relayHost]);
  expect(view("", false)).toEqual([]);
  expect(list).toHaveBeenLastCalledWith(false);
  await laptop.signIn("second");
  list.mockClear();
  expect(view(google.phone.id)).toEqual([]);
  expect(list).toHaveBeenLastCalledWith(false);
});
