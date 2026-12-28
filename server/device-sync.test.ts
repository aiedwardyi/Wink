import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { hostname, platform, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createDevicePresence } from "./device-presence.ts";
import {
  DEVICE_DIR,
  DEVICE_STALE_MS,
  deviceDisplayName,
  heldRemovals,
  listDevices,
  loadDeviceName,
  machineKey,
  namedDevicePeers,
  pickerDevices,
  saveDeviceName,
  scanDevices,
  writeDeviceRecord,
} from "./device-sync.ts";
import { osMachineId, readBootId, readOsMachineId } from "./machine-id.ts";
import { memoryJobMachine } from "./memory-sync.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { testHome } from "./testing/test-home.ts";

const { relayDeviceUrl } = createRequire(import.meta.url)("../electron/device-window.cjs");

const temps = createTempDirs();
afterAll(() => temps.remove());

const NOW = 1_800_000_000_000;
const freshDir = () => temps.make(join(tmpdir(), "orbit-devices-"));
const rec = (id: string, host = `${id}.tail1234.ts.net`) => ({ deviceId: id, name: id, host });

vi.mock("node:child_process", { spy: true });
vi.mock("node:os", { spy: true });
vi.mock("node:worker_threads", { spy: true });

/** A tool that answers after the caller moved on, like reg.exe does. */
function osAnswers(text: string) {
  return vi.mocked(Worker).mockImplementation(function () {
    const worker = new EventEmitter();
    setImmediate(() => worker.emit("message", text));
    // SAFETY: readOsMachineId only listens to the worker.
    return worker as Worker;
  });
}

describe("device sync", () => {
  it("keeps launch presence checking until its mirror record is known", () => {
    const folder = freshDir();
    for (const id of ["home", "laptop", "work"]) writeDeviceRecord(folder, rec(id), NOW - DEVICE_STALE_MS - 1);
    const items = listDevices(folder, "home", NOW, undefined, (id) => id === "laptop");
    expect(items.find((item) => item.deviceId === "home")).toMatchObject({ current: true, offline: false, checking: false });
    expect(items.find((item) => item.deviceId === "work")).toMatchObject({ offline: false, checking: true });
    expect(items.find((item) => item.deviceId === "laptop")).toMatchObject({ offline: true, checking: false });
  });

  it("uses Wink names for setup peers and keeps host names only as a fallback", () => {
    const peers = [rec("desktop"), rec("laptop"), rec("unknown")];
    const devices = [{ ...rec("desktop"), name: "Home" }, { ...rec("laptop"), name: "Work" }];
    expect(namedDevicePeers(peers, devices)).toEqual([
      { ...rec("desktop"), name: "Home" }, { ...rec("laptop"), name: "Work" }, rec("unknown"),
    ]);
    expect(namedDevicePeers(peers, [{ ...rec("desktop"), name: "  " }])[0]?.name).toBe("desktop");
  });

  it("writes name, host and time only, never a secret", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), key: "a".repeat(64), cookie: "orbit_remote=x" } as never, NOW);
    const text = readFileSync(join(folder, DEVICE_DIR, "home.json"), "utf8");
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["deviceId", "host", "lastSeen", "name"]);
    expect(text).not.toMatch(/key|cookie|orbit_remote|a{64}/);
  });

  it("keeps the laptop flag", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("laptop"), laptop: true }, NOW);
    writeDeviceRecord(folder, rec("home"), NOW);
    expect(listDevices(folder, "home", NOW).map((d) => [d.deviceId, d.laptop])).toEqual([["home", undefined], ["laptop", true]]);
  });

  it("rejects a host that is not a plain hostname", () => {
    expect(() => writeDeviceRecord(freshDir(), rec("home", "evil.com/x?y"), NOW)).toThrow();
  });

  it("ignores corrupt, invalid and non-json files", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW);
    const dir = join(folder, DEVICE_DIR);
    writeFileSync(join(dir, "bad.json"), "{nope");
    writeFileSync(join(dir, "wrong.json"), JSON.stringify({ deviceId: "x", name: "x", host: "https://evil.com", lastSeen: NOW }));
    writeFileSync(join(dir, "notes.txt"), "hi");
    expect(listDevices(folder, "home", NOW).map((d) => d.deviceId)).toEqual(["home"]);
    expect(readdirSync(dir)).toHaveLength(4);
  });

  it("returns nothing when the folder has no records", () => {
    const folder = freshDir();
    expect(listDevices(folder, "home", NOW)).toEqual([]);
    mkdirSync(join(folder, DEVICE_DIR));
    expect(listDevices(folder, "home", NOW)).toEqual([]);
  });

  it("marks the current device", () => {
    const folder = freshDir();
    for (const id of ["home", "work", "laptop"]) writeDeviceRecord(folder, rec(id), NOW);
    const list = listDevices(folder, "work", NOW);
    expect(list.map((d) => [d.deviceId, d.current])).toEqual([["home", false], ["laptop", false], ["work", true]]);
  });

  it("marks a device offline once its record is stale", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW - DEVICE_STALE_MS - 1);
    writeDeviceRecord(folder, rec("work"), NOW - DEVICE_STALE_MS);
    const byId = Object.fromEntries(listDevices(folder, "x", NOW).map((d) => [d.deviceId, d.offline]));
    expect(byId).toEqual({ home: true, work: false });
  });

  it("saves a trimmed name that a fresh load reads back", () => {
    const dataDir = freshDir();
    expect(loadDeviceName(dataDir)).toBeNull();
    expect(saveDeviceName(dataDir, "  Home  ")).toBe("Home");
    expect(loadDeviceName(dataDir)).toBe("Home");
  });

  it("rejects an empty or over-64 name", () => {
    const dataDir = freshDir();
    expect(() => saveDeviceName(dataDir, "   ")).toThrow();
    expect(() => saveDeviceName(dataDir, "x".repeat(65))).toThrow();
    expect(saveDeviceName(dataDir, "x".repeat(64))).toHaveLength(64);
  });

  it("ignores a corrupt name file", () => {
    const dataDir = freshDir();
    writeFileSync(join(dataDir, "device-name.json"), "{nope");
    expect(loadDeviceName(dataDir)).toBeNull();
  });

  it("reports an unreadable root, a missing device directory, and bad records", () => {
    expect(scanDevices(join(freshDir(), "missing"))).toMatchObject({ rootError: true, records: [], unreadable: [] });
    const empty = freshDir();
    expect(scanDevices(empty)).toMatchObject({ rootError: false, dirError: "absent", records: [] });
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW);
    writeFileSync(join(folder, DEVICE_DIR, "work.json"), "{nope");
    writeFileSync(join(folder, DEVICE_DIR, "notes.txt"), "hi");
    const scan = scanDevices(folder);
    expect(scan.dirError).toBeNull();
    expect(scan.records.map((item) => item.deviceId)).toEqual(["home"]);
    expect(scan.unreadable.map((item) => item.stem)).toEqual(["work"]);
    expect(scan.unreadable[0]?.mtimeMs).toBeGreaterThan(0);
    expect(listDevices(folder, "home", NOW).map((item) => item.deviceId)).toEqual(["home"]);
  });

  it("prefers the saved name, then the env name, then the hostname", () => {
    expect(deviceDisplayName("Home", "Env", "EDWARD-PC")).toBe("Home");
    expect(deviceDisplayName(null, " Env ", "EDWARD-PC")).toBe("Env");
    expect(deviceDisplayName(null, "  ", "EDWARD-PC")).toBe("EDWARD-PC");
    expect(deviceDisplayName(null, undefined, "EDWARD-PC")).toBe("EDWARD-PC");
  });
});

describe("relay presence", () => {
  const BASE = "wink.test";
  const relay = (label: string) => `${label.padEnd(16, "a")}.${BASE}`;
  // The record schema shipped before relay presence, as older PCs still read it.
  const oldReader = z.object({
    deviceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/),
    name: z.string().trim().min(1).max(64),
    host: z.string().max(253).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/),
    lastSeen: z.number().int().nonnegative(),
    laptop: z.boolean().optional(),
    chatSync: z.literal(2).optional(),
  });

  it("keeps a relay host next to the tailnet host", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home"), chatSync: 2 }, NOW);
    expect(listDevices(folder, "home", NOW)[0]).toMatchObject({ host: "home.tail1234.ts.net", relayHost: relay("home") });
  });

  it("stays readable by older PCs, including a relay-only record", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home"), chatSync: 2 }, NOW);
    writeDeviceRecord(folder, { ...rec("cafe", relay("cafe")), relayHost: relay("cafe"), chatSync: 2 }, NOW);
    for (const id of ["home", "cafe"]) {
      expect(oldReader.safeParse(JSON.parse(readFileSync(join(folder, DEVICE_DIR, `${id}.json`), "utf8"))).success).toBe(true);
    }
    expect(scanDevices(folder).unreadable).toEqual([]);
  });

  it("shows a reinstalled PC once: its stale old id on the same tailnet host drops out", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("laptop-old"), name: "Laptop", host: "laptop.tail1234.ts.net", laptop: true }, NOW - 2 * 60 * 60_000);
    writeDeviceRecord(folder, { ...rec("laptop-new"), name: "LAPTOP-7Q2", host: "laptop.tail1234.ts.net", laptop: true }, NOW);
    writeDeviceRecord(folder, rec("home"), NOW);
    writeDeviceRecord(folder, rec("work"), NOW - 2 * 60 * 60_000);
    expect(listDevices(folder, "laptop-new", NOW).map((d) => [d.deviceId, d.current])).toEqual([["home", false], ["laptop-new", true], ["work", false]]);
    expect(listDevices(folder, "home", NOW).map((d) => d.deviceId)).toEqual(["home", "laptop-new", "work"]);
    expect(listDevices(folder, "home", NOW + 3 * DEVICE_STALE_MS).map((d) => d.deviceId)).toEqual(["home", "laptop-new", "work"]);
  });

  it("shows a reinstalled PC once right away, by machine key or tailnet host", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("lap-old", "laptop.tail1234.ts.net"), name: "LAPTOP" }, NOW - 3 * 60_000);
    writeDeviceRecord(folder, { ...rec("lap-new", "laptop.tail1234.ts.net"), name: "LAPTOP", machine: "0123456789abcdef" }, NOW);
    writeDeviceRecord(folder, { deviceId: "relay-old", name: "Den", host: relay("denold"), relayHost: relay("denold"), machine: "fedcba9876543210" }, NOW - 60_000);
    writeDeviceRecord(folder, { deviceId: "relay-new", name: "Den", host: relay("dennew"), relayHost: relay("dennew"), machine: "fedcba9876543210" }, NOW);
    writeDeviceRecord(folder, rec("home"), NOW);
    expect(listDevices(folder, "lap-new", NOW).map((d) => d.deviceId)).toEqual(["relay-new", "home", "lap-new"]);
    expect(listDevices(folder, "home", NOW).map((d) => d.deviceId)).toEqual(["relay-new", "home", "lap-new"]);
  });

  it("keys a PC by machine and data dir", async () => {
    const os = vi.mocked(platform).mockReturnValue("darwin");
    const query = osAnswers('    "IOPlatformUUID" = "11111111-2222-3333-4444-555555555555"\n');
    try {
      const id = await readOsMachineId();
      const first = machineKey("/a/.orbit", id);
      expect(first).toMatch(/^[0-9a-f]{32}$/);
      expect(first).not.toContain("11111111222233334444555555555555");
      expect(first).toBe(machineKey("/a/.orbit", id));
      expect(first).not.toBe(machineKey("/b/.orbit", id));
      osAnswers("");
      expect(machineKey("/a/.orbit", await readOsMachineId())).toBeUndefined();
    } finally {
      os.mockRestore();
      query.mockRestore();
    }
  });

  it("reads the Windows boot number when available and leaves older systems on uptime", async () => {
    const os = vi.mocked(platform).mockReturnValue("win32");
    const query = osAnswers("    BootId    REG_DWORD    0x12a\r\n");
    try {
      expect(await readBootId()).toBe("0x12a");
      osAnswers("");
      expect(await readBootId()).toBeUndefined();
    } finally {
      os.mockRestore();
      query.mockRestore();
    }
  });

  it("asks the OS for the machine once a start, without holding it up, and gives the same identity", async () => {
    const os = vi.mocked(platform).mockReturnValue("win32");
    const query = osAnswers("    MachineGuid    REG_SZ    11111111-1111-1111-1111-111111111111\r\n");
    query.mockClear();
    const here = [vi.mocked(execFileSync), vi.mocked(execFile)];
    for (const run of here) run.mockClear();
    try {
      const id = await readOsMachineId();
      for (const run of here) expect(run).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalledTimes(1);
      const dir = resolve("/a/.orbit");
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      expect(id).toBe("1".repeat(32));
      const local = ["wink-device", hostname(), userInfo().username, testHome(), dir].join("\0");
      expect(machineKey(dir, id)).toBe(hash(local).slice(0, 16) + hash(`${local}\0${id}`).slice(0, 16));
      expect(memoryJobMachine(dir, id)).toBe(hash(`wink-memory-jobs\0${id}\0${dir}`).slice(0, 12));
      expect(query).toHaveBeenCalledTimes(1);
      vi.resetModules();
      expect((await import("./machine-id.ts")).osMachineId).toBe(osMachineId);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      os.mockRestore();
      query.mockRestore();
    }
  });

  it.skipIf(process.platform !== "win32")("reads this PC's own id from the OS", async () => {
    const answer = execFileSync("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"], { encoding: "utf8", windowsHide: true });
    const id = await readOsMachineId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(answer.replaceAll("-", "").toLowerCase()).toContain(id);
  });

  it("keeps live PCs with the same name and paths separate from every PC", async () => {
    const os = vi.mocked(platform).mockReturnValue("win32");
    const query = osAnswers("    MachineGuid    REG_SZ    11111111-1111-1111-1111-111111111111\r\n");
    try {
      const first = machineKey("/a/.orbit", await readOsMachineId());
      const folder = freshDir();
      osAnswers("    MachineGuid    REG_SZ    22222222-2222-2222-2222-222222222222\r\n");
      const second = machineKey("/a/.orbit", await readOsMachineId());
      writeDeviceRecord(folder, { ...rec("pc-a"), name: "PC", machine: first }, NOW - 60_000);
      writeDeviceRecord(folder, { ...rec("pc-b"), name: "PC", machine: second }, NOW);
      for (const current of ["pc-a", "pc-b", "observer"]) {
        expect(listDevices(folder, current, NOW).map((device) => device.deviceId)).toEqual(["pc-a", "pc-b"]);
      }
    } finally {
      os.mockRestore();
      query.mockRestore();
    }
  });

  it("never merges different machines, even on one tailnet host, or different hosts", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("a", "pc.tail1234.ts.net"), machine: "aaaaaaaaaaaaaaaa" }, NOW - 60_000);
    writeDeviceRecord(folder, { ...rec("b", "pc.tail1234.ts.net"), machine: "bbbbbbbbbbbbbbbb" }, NOW);
    writeDeviceRecord(folder, { ...rec("copy", "pc-1.tail1234.ts.net") }, NOW - 2 * 60 * 60_000);
    writeDeviceRecord(folder, { deviceId: "r1", name: "r1", host: relay("relayone"), relayHost: relay("relayone") }, NOW);
    writeDeviceRecord(folder, { deviceId: "r2", name: "r2", host: relay("relaytwo"), relayHost: relay("relaytwo") }, NOW);
    expect(listDevices(folder, "x", NOW).map((d) => d.deviceId)).toEqual(["a", "b", "copy", "r1", "r2"]);
  });

  it("hides a removed offline PC on every PC until it runs Wink again", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("laptop-old"), NOW - 2 * 60 * 60_000);
    writeDeviceRecord(folder, rec("work"), NOW);
    writeDeviceRecord(folder, { ...rec("home"), removed: heldRemovals(folder, { "laptop-old": NOW }) }, NOW);
    expect(listDevices(folder, "home", NOW).map((d) => d.deviceId)).toEqual(["home", "work"]);
    expect(listDevices(folder, "work", NOW).map((d) => d.deviceId)).toEqual(["home", "work"]);
    expect(listDevices(folder, "laptop-old", NOW).map((d) => d.deviceId)).toEqual(["home", "laptop-old", "work"]);
    writeDeviceRecord(folder, rec("laptop-old"), NOW + 1);
    expect(listDevices(folder, "work", NOW + 1).map((d) => d.deviceId)).toEqual(["home", "laptop-old", "work"]);
    expect(heldRemovals(folder, { "laptop-old": NOW, gone: NOW })).toEqual({});
  });

  it("removing a PC rewrites only this PC's own record", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW);
    writeDeviceRecord(folder, rec("laptop-old"), NOW - 2 * 60 * 60_000);
    const data = { "threads-v2/bot/thread/w1/head.json": "{}", "changes/1-laptop-old-x.json": "{}", "memory-v2/bot/abcdefabcdef.json": "{}", "board/laptop-old/deleted.json": "{}" };
    for (const [path, text] of Object.entries(data)) {
      mkdirSync(join(folder, path, ".."), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    const files = () => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, readFileSync(path, "utf8")];
    }));
    const before = files();
    writeDeviceRecord(folder, { ...rec("home"), removed: heldRemovals(folder, { "laptop-old": NOW }) }, NOW);
    const after = files();
    const own = join(folder, DEVICE_DIR, "home.json");
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const path of Object.keys(before)) if (path !== own) expect(after[path]).toBe(before[path]);
    expect(JSON.parse(after[own]!).removed).toEqual({ "laptop-old": NOW });
  });

  it("reads old records and drops a relay host that is not a relay label", () => {
    const folder = freshDir();
    const dir = join(folder, DEVICE_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "old.json"), JSON.stringify({ deviceId: "old", name: "Old", host: "old.tail1234.ts.net", lastSeen: NOW }));
    for (const [id, bad] of [["a", "evil.example"], ["b", "https://abcdefghijklmnop.wink.test"], ["c", "ABCDEFGHIJKLMNOP.wink.test"], ["d", 42]]) {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ deviceId: id, name: id, host: `${id}.tail1234.ts.net`, relayHost: bad, lastSeen: NOW }));
    }
    const list = listDevices(folder, "old", NOW);
    expect(list.map((d) => [d.deviceId, d.relayHost])).toEqual([["a", undefined], ["b", undefined], ["c", undefined], ["d", undefined], ["old", undefined]]);
    expect(scanDevices(folder).unreadable).toEqual([]);
  });

  it("sends a relay phone only to relay hosts under this base", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home") }, NOW);
    writeDeviceRecord(folder, { ...rec("cafe", relay("cafe")), relayHost: relay("cafe") }, NOW);
    writeDeviceRecord(folder, rec("work"), NOW);
    writeDeviceRecord(folder, { ...rec("lab"), relayHost: `${"l".padEnd(16, "a")}.other.test` }, NOW);
    const picked = pickerDevices(listDevices(folder, "home", NOW), BASE);
    expect(picked.map((d) => [d.deviceId, d.host, d.current])).toEqual([
      ["cafe", relay("cafe"), false],
      ["home", relay("home"), true],
    ]);
    expect(JSON.stringify(picked)).not.toContain("ts.net");
    expect(JSON.stringify(picked)).not.toContain("relayHost");
  });

  it("tells the owner's PCs the members' labels, never a page, and drops a list that is not labels", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home"), memberLabels: ["m".repeat(16)] }, NOW);
    writeDeviceRecord(folder, { ...rec("work"), memberLabels: [] }, NOW);
    const listed = listDevices(folder, "work", NOW);
    expect(listed.map((pc) => pc.memberLabels)).toEqual([["m".repeat(16)], undefined]);
    for (const base of [null, BASE]) expect(JSON.stringify(pickerDevices(listed, base))).not.toMatch(/memberLabels|mmmm/);
    const path = join(folder, DEVICE_DIR, "home.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), memberLabels: ["Not a label"] }));
    expect(listDevices(folder, "work", NOW)[0]).toMatchObject({ deviceId: "home", memberLabels: undefined });
  });

  it("keeps the tailnet picker exactly as before", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home") }, NOW);
    writeDeviceRecord(folder, { ...rec("cafe", relay("cafe")), relayHost: relay("cafe") }, NOW);
    writeDeviceRecord(folder, rec("work"), NOW);
    const picked = pickerDevices(listDevices(folder, "home", NOW), null);
    expect(picked).toEqual([
      { deviceId: "home", name: "home", host: "home.tail1234.ts.net", lastSeen: NOW, current: true, offline: false, checking: false },
      { deviceId: "work", name: "work", host: "work.tail1234.ts.net", lastSeen: NOW, current: false, offline: false, checking: false },
    ]);
  });

  it("pickerDevices keeps a relay-only PC on desktop with its relay host", () => {
    const folder = freshDir();
    const other = `${"l".padEnd(16, "a")}.other.test`;
    writeDeviceRecord(folder, rec("home"), NOW);
    writeDeviceRecord(folder, { ...rec("cafe", relay("cafe")), relayHost: relay("cafe") }, NOW);
    writeDeviceRecord(folder, { ...rec("lab", other), relayHost: other }, NOW);
    const picked = pickerDevices(listDevices(folder, "home", NOW), null, BASE, NOW);
    expect(picked.map((d) => [d.deviceId, d.host, d.offline])).toEqual([
      ["cafe", relay("cafe"), false],
      ["home", "home.tail1234.ts.net", false],
    ]);
    expect(JSON.stringify(picked)).not.toContain("relayHost");
  });

  it("gives a PC whose tailnet host does not answer its team relay host", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
    const probed = listDevices(folder, "home", NOW).map((item) => ({ ...item, offline: true, checking: false }));
    expect(pickerDevices(probed, null, BASE, NOW)).toEqual([
      { deviceId: "work", name: "work", host: relay("work"), lastSeen: NOW, current: false, offline: false, checking: false },
    ]);
  });

  it.each([false, true])("keeps the first desktop pick on Tailscale before local host discovery (mirror known %s)", async (known) => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW);
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW - DEVICE_STALE_MS - 1);
    let answer!: (response: Response) => void;
    const request = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const presence = createDevicePresence(request);
    const listed = listDevices(folder, "home", NOW, undefined, () => known);
    const pick = (host: string | undefined) => pickerDevices(presence(listed, host, true), null, BASE, NOW);
    expect(pick(undefined).find((item) => item.deviceId === "work")).toMatchObject({ host: "work.tail1234.ts.net", offline: false, checking: true });
    expect(request).not.toHaveBeenCalled();
    expect(pick("home.tail1234.ts.net").find((item) => item.deviceId === "work")).toMatchObject({ host: "work.tail1234.ts.net", offline: false, checking: true });
    answer(Response.json({ app: "openmausbot" }));
    await vi.waitFor(() => expect(pick("home.tail1234.ts.net").find((item) => item.deviceId === "work")).toMatchObject({ host: "work.tail1234.ts.net", offline: false, checking: false }));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("falls back to relay after a failed Tailscale probe following local host discovery", async () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
    const request = vi.fn().mockRejectedValue(new Error("offline"));
    const presence = createDevicePresence(request);
    const listed = listDevices(folder, "home", NOW);
    const pick = (host: string | undefined) => pickerDevices(presence(listed, host, true), null, BASE, NOW)[0];
    expect(pick(undefined)).toMatchObject({ host: "work.tail1234.ts.net", offline: false, checking: true });
    expect(request).not.toHaveBeenCalled();
    expect(pick("home.tail1234.ts.net")).toMatchObject({ host: "work.tail1234.ts.net", offline: false, checking: true });
    await vi.waitFor(() => expect(pick("home.tail1234.ts.net")).toMatchObject({ host: relay("work"), offline: false, checking: false }));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("falls back to relay when a fresh PC's Tailscale probe times out", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      const folder = freshDir();
      writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
      const request = vi.fn((_url, init) => new Promise<Response>((_done, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("offline")));
      }));
      const presence = createDevicePresence(request);
      const listed = listDevices(folder, "home", NOW);
      const pick = () => pickerDevices(presence(listed, "home.tail1234.ts.net"), null, BASE, NOW)[0];
      expect(pick()).toMatchObject({ host: "work.tail1234.ts.net", offline: false, checking: true });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(pick()).toEqual({ deviceId: "work", name: "work", host: relay("work"), lastSeen: NOW, current: false, offline: false, checking: false });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps relay fallback when local Tailscale discovery settles without a host", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW - DEVICE_STALE_MS - 1);
    const request = vi.fn();
    const presence = createDevicePresence(request);
    const listed = listDevices(folder, "home", NOW);
    expect(pickerDevices(presence(listed, undefined, false), null, BASE, NOW)[0]).toMatchObject({ host: relay("work"), offline: true, checking: false });
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps a PC whose tailnet host answers exactly as today", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home") }, NOW);
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
    const listed = listDevices(folder, "home", NOW).map((item) => (item.current ? item : { ...item, checking: true }));
    expect(pickerDevices(listed, null, BASE, NOW)).toEqual(pickerDevices(listed, null));
    expect(pickerDevices(listed, null, BASE, NOW).map((d) => d.host)).toEqual(["home.tail1234.ts.net", "work.tail1234.ts.net"]);
  });

  it("no baked team relay keeps today's picker", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("cafe", relay("cafe")), relayHost: relay("cafe") }, NOW);
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
    const listed = listDevices(folder, "home", NOW).map((item) => ({ ...item, offline: true }));
    expect(pickerDevices(listed, null, null, NOW).map((d) => [d.deviceId, d.host])).toEqual([["work", "work.tail1234.ts.net"]]);
  });

  it("takes a relay PC's presence on desktop from its record", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW);
    writeDeviceRecord(folder, { ...rec("cafe", relay("cafe")), relayHost: relay("cafe") }, NOW);
    writeDeviceRecord(folder, { ...rec("dorm", relay("dorm")), relayHost: relay("dorm") }, NOW - DEVICE_STALE_MS - 1);
    const request = vi.fn();
    const listed = createDevicePresence(request)(listDevices(folder, "home", NOW), "home.tail1234.ts.net");
    expect(pickerDevices(listed, null, BASE, NOW).map((d) => [d.deviceId, d.offline])).toEqual([["cafe", false], ["dorm", true], ["home", false]]);
    expect(request).not.toHaveBeenCalled();
  });

  it("gives the local app both routes and keeps live tailnet presence for stale records", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("home"), relayHost: relay("home") }, NOW);
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
    writeDeviceRecord(folder, { ...rec("dorm"), relayHost: relay("dorm") }, NOW - DEVICE_STALE_MS - 1);
    // The tailnet answers for every other PC.
    const listed = listDevices(folder, "home", NOW).map((item) => (item.current ? item : { ...item, offline: false, checking: false }));
    const picked = pickerDevices(listed, null, BASE, NOW, true);
    expect(picked.map((d) => [d.deviceId, d.host, d.relayHost, d.offline, d.checking])).toEqual([
      ["dorm", "dorm.tail1234.ts.net", relay("dorm"), false, false],
      ["home", "home.tail1234.ts.net", undefined, false, false],
      ["work", "work.tail1234.ts.net", relay("work"), false, false],
    ]);
    // main.mjs sends that host to the PC's Google sign-in page, never a key.
    const opened = relayDeviceUrl(picked.find((d) => d.deviceId === "work")?.relayHost, BASE);
    expect(opened).toBe(`https://${relay("work")}/pair?g=1`);
    expect(opened).not.toMatch(/key|token|remote/);
    // A tailnet browser and another PC's window keep the tailnet hosts.
    expect(pickerDevices(listed, null, BASE, NOW).map((d) => d.host)).toEqual(["dorm.tail1234.ts.net", "home.tail1234.ts.net", "work.tail1234.ts.net"]);
  });

  it("keeps the base relay route on loopback when the tailnet does not answer", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, { ...rec("work"), relayHost: relay("work") }, NOW);
    writeDeviceRecord(folder, { ...rec("dorm"), relayHost: relay("dorm") }, NOW - DEVICE_STALE_MS - 1);
    const listed = listDevices(folder, "home", NOW).map((item) => ({ ...item, unreachable: true }));
    const picked = pickerDevices(listed, null, BASE, NOW, true);
    expect(picked).toEqual(pickerDevices(listed, null, BASE, NOW));
    expect(picked.map((d) => [d.host, d.offline])).toEqual([[relay("dorm"), true], [relay("work"), false]]);
  });

  it("leaves the link window only to PCs with no signed-in path", () => {
    const folder = freshDir();
    writeDeviceRecord(folder, rec("home"), NOW);
    writeDeviceRecord(folder, rec("work"), NOW);
    writeDeviceRecord(folder, { ...rec("lab"), relayHost: `${"l".padEnd(16, "a")}.other.test` }, NOW);
    writeDeviceRecord(folder, { ...rec("cafe"), relayHost: relay("cafe") }, NOW);
    const listed = listDevices(folder, "home", NOW).map((item) => ({ ...item, checking: false }));
    const hosts = (team: string | null) => Object.fromEntries(pickerDevices(listed, null, team, NOW, true).map((d) => [d.deviceId, d.relayHost ?? d.host]));
    expect(hosts(BASE)).toEqual({ cafe: relay("cafe"), home: "home.tail1234.ts.net", lab: "lab.tail1234.ts.net", work: "work.tail1234.ts.net" });
    // No baked team relay: every PC stays on its tailnet window.
    expect(hosts(null)).toEqual({ cafe: "cafe.tail1234.ts.net", home: "home.tail1234.ts.net", lab: "lab.tail1234.ts.net", work: "work.tail1234.ts.net" });
    for (const host of ["work.tail1234.ts.net", "lab.tail1234.ts.net"]) expect(relayDeviceUrl(host, BASE)).toBe("");
  });

  it("adds a trusted relay candidate to setup peers without replacing their tailnet host", () => {
    const peers = [rec("desktop"), rec("laptop")];
    const devices = [{ ...rec("desktop"), name: "Home", relayHost: relay("desktop") }, { ...rec("laptop"), name: "Work", relayHost: `${"l".padEnd(16, "a")}.other.test` }];
    expect(namedDevicePeers(peers, devices, BASE)).toEqual([{ ...rec("desktop"), name: "Home", relayHost: relay("desktop") }, { ...rec("laptop"), name: "Work" }]);
    expect(namedDevicePeers(peers, devices)).toEqual([{ ...rec("desktop"), name: "Home" }, { ...rec("laptop"), name: "Work" }]);
  });
});
