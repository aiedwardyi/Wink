import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { DEVICE_DIR, listDevices, recordDeviceLoad, writeDeviceRecord } from "./device-sync.ts";
import { checkedHosts, createOwnHosts, createPcLoadReceipts, createPcLoadSampler, loadRemoteHosts, PC_LOAD_STALE_MS, pcLoadText, spawnHostFor, type PcLoad } from "./pc-load.ts";
import { soonAfterWake, wakeClock } from "./pc-wake.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { ram, scarce } from "./testing/ram.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

const GB = 1024 ** 3;
const NOW = 1_800_000_000_000;
const core = (busy: number, idle: number) => ({ model: "cpu", speed: 1, times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
const load = (cpu: number, at = NOW): PcLoad => ({ cpu, memUsed: 8 * GB, memTotal: 32 * GB, at });
const received = (cpu: number, receivedAt = NOW, at = receivedAt) => ({ ...load(cpu, at), receivedAt });

describe("pc load sampler", () => {
  function sampleRam(os: ReturnType<typeof ram>) {
    let elapsed = 0;
    const sampler = createPcLoadSampler({
      ...os,
      cpus: () => [core(elapsed / 2, elapsed / 2)],
    }, () => NOW + elapsed, () => elapsed);
    elapsed = 30_000;
    return sampler.sample();
  }

  it("Mac load leaves reclaimable file cache out of used memory on both page sizes", () => {
    for (const size of [4_096, 16_384]) {
      expect(sampleRam(ram("darwin", "cached", size))).toMatchObject({
        memTotal: 32 * GB, memUsed: 12 * GB,
      });
    }
  });

  it("a full Mac and Windows and Linux PCs still report memory in use from their free bytes", () => {
    for (const [platform, state] of scarce) {
      expect(sampleRam(ram(platform, state)), platform).toMatchObject({
        memTotal: 32 * GB, memUsed: 32 * GB - 64 * 1024 ** 2,
      });
    }
  });

  it("samples on the first read after an awake gap but drops an interval spanning a wake", () => {
    const start = Date.now() + 3_600_000;
    const tick = wakeClock(10_000);
    let elapsed = 0;
    let free = GB;
    const sampler = createPcLoadSampler({
      cpus: () => [core(Math.min(elapsed, 30_000), Math.max(0, elapsed - 30_000))],
      freemem: () => free, totalmem: () => 2 * GB,
    }, () => start + elapsed, () => elapsed);
    tick(start);
    const advance = (ms: number) => { elapsed += ms; tick(start + elapsed); };
    advance(30_000);
    const first = sampler.sample()!;
    expect(first.cpu).toBe(100);
    free = GB / 2;
    for (let i = 0; i < 24; i++) advance(10_000);
    expect(sampler.sample()).toMatchObject({
      at: start + elapsed, session: first.session, seq: first.seq + 1, cpu: 0, memUsed: 1.5 * GB,
    });
    expect(sampler.health()?.sampleAgeMs).toBe(0);
    advance(96_000);
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.health()).toBeUndefined();
    advance(30_000);
    const after = sampler.sample()!;
    expect(after.session).not.toBe(first.session);
    expect(after.cpu).toBe(0);
  });

  it("does not record a wake when the PC list reopens after a sampling gap", () => {
    const wakeWindowMs = 600_000;
    const start = Date.now() + wakeWindowMs + 1;
    let at = start;
    const sampler = createPcLoadSampler({ cpus: () => [core(at - start, at - start)], freemem: () => GB, totalmem: () => 2 * GB }, () => at);
    at += 30_000;
    expect(sampler.sample()).toMatchObject({ cpu: 50 });
    at += 96_000;
    expect(soonAfterWake(at, wakeWindowMs)).toBe(false);
    expect(sampler.sample()).toBeUndefined();
    expect(soonAfterWake(at, wakeWindowMs)).toBe(false);
  });

  it("withholds CPU after sleep until a new interval has elapsed", () => {
    const ticks = [[core(0, 0)], [core(27_000, 3_000)], [core(113_400, 12_600)], [core(140_400, 15_600)]];
    let at = NOW;
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift()!, freemem: () => GB, totalmem: () => 2 * GB }, () => at);
    at += 30_000;
    const before = sampler.sample();
    expect(before).toMatchObject({ cpu: 90 });
    at += 96_000;
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.latest()).toBeUndefined();
    expect(sampler.health()).toBeUndefined();
    at += 30_000;
    expect(sampler.sample()).toMatchObject({ cpu: 90, at });
    expect(sampler.latest()?.session).not.toBe(before?.session);
  });

  it("withholds zero-length and reset intervals, and reports 0% for an idle interval", () => {
    const ticks = [
      [core(100, 900), core(100, 900)], [core(100, 900), core(100, 900)],
      [core(10, 90), core(1_000, 1_800)], [core(10, 190), core(1_000, 1_900)],
    ];
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift()!, freemem: () => GB, totalmem: () => 2 * GB });
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.sample()).toMatchObject({ cpu: 0 });
  });

  it("reads CPU as the busy share of every core since the last sample, and memory as in use of total", () => {
    const ticks = [
      [core(100, 900), core(100, 900)], [core(400, 1_000), core(100, 1_600)], [core(400, 1_500), core(100, 2_100)],
    ];
    let free = 24 * GB;
    let at = NOW;
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift() ?? [], freemem: () => free, totalmem: () => 32 * GB }, () => at);
    expect(sampler.latest()).toBeUndefined();
    at += 30_000;
    // 300 busy of 1,100 spent: 27%.
    const first = sampler.sample();
    expect(first).toMatchObject({ cpu: 27, memUsed: 8 * GB, memTotal: 32 * GB, at: NOW + 30_000 });
    free = 0;
    expect(sampler.latest()?.cpu).toBe(27);
    expect(sampler.sample()).toMatchObject({ cpu: 0, memUsed: 32 * GB, session: first!.session, seq: first!.seq + 1 });
  });

  it("ages samples on a monotonic clock", () => {
    const ticks = [[core(0, 0)], [core(90, 10)]];
    let at = NOW;
    let mono = 0;
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift()!, freemem: () => GB, totalmem: () => 2 * GB }, () => at, () => mono);
    const first = sampler.sample()!;
    at -= 600_000;
    mono = 1_000;
    expect(sampler.health()).toEqual({ session: first.session, sampleSeq: first.seq, sampleAgeMs: 1_000 });
  });

  it("waits for a valid interval when a core comes or goes between samples", () => {
    const ticks = [[core(100, 1_000)], [core(200, 1_000), core(200, 1_000)], [core(300, 1_000)], [core(400, 1_000)]];
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift()!, freemem: () => GB, totalmem: () => 2 * GB });
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.sample()).toMatchObject({ cpu: 100 });
  });

  it("costs well under a millisecond per sample on this machine", () => {
    const sampler = createPcLoadSampler();
    const start = performance.now();
    for (let i = 0; i < 100; i++) sampler.sample();
    expect((performance.now() - start) / 100).toBeLessThan(1);
  });
});

describe("pc load in the presence record", () => {
  it.each([-600_000, 600_000])("expires skewed load after local receipt even across republishes and restart (%d ms)", (skew) => {
    const folder = temps.make(join(tmpdir(), "orbit-pc-load-"));
    const record = { deviceId: "work", name: "Work", host: "work.tail1234.ts.net", load: { ...load(91, NOW + skew), session: "0123456789abcdef", seq: 100 } };
    const receipt = createPcLoadReceipts(folder);
    const path = join(folder, DEVICE_DIR, "work.json");
    const publish = (at: number) => {
      writeDeviceRecord(folder, record, at + skew);
    };
    const read = (now: number, track = receipt) => listDevices(folder, "home", now, undefined, undefined, track)[0]?.load;
    publish(NOW);
    recordDeviceLoad(path, receipt, NOW);
    publish(NOW + 30_000);
    expect(read(NOW + 30_000)).toEqual({ ...record.load, receivedAt: NOW });
    expect(read(NOW + PC_LOAD_STALE_MS - 1)?.cpu).toBe(91);
    expect(read(NOW + PC_LOAD_STALE_MS)).toBeUndefined();
    expect(read(NOW + PC_LOAD_STALE_MS, createPcLoadReceipts(folder))).toBeUndefined();
    expect(listDevices(folder, "home", NOW + PC_LOAD_STALE_MS)[0]).not.toHaveProperty("load");
    const old = record.load;
    record.load = { ...old, ...load(43, NOW + skew + 240_000), seq: old.seq + 1 };
    publish(NOW + 240_000);
    expect(read(NOW + 240_000)?.cpu).toBe(43);
    record.load = old;
    publish(NOW + 245_000);
    expect(read(NOW + 245_000, createPcLoadReceipts(folder))).toBeUndefined();
  });

  it("keeps a record whose load it cannot read, without the load", () => {
    const folder = temps.make(join(tmpdir(), "orbit-pc-load-"));
    mkdirSync(join(folder, DEVICE_DIR), { recursive: true });
    writeFileSync(join(folder, DEVICE_DIR, "work.json"), JSON.stringify({ deviceId: "work", name: "Work", host: "work.tail1234.ts.net", lastSeen: NOW, load: { cpu: "busy" } }));
    const [device] = listDevices(folder, "home", NOW, undefined, undefined, createPcLoadReceipts(folder));
    expect(device).toMatchObject({ deviceId: "work", offline: false });
    expect(device).not.toHaveProperty("load");
  });
});

describe("pc_load text", () => {
  const hosts = { work: { enabled: true, ssh: "me@work-box" }, den: { enabled: false } };
  const pc = (name: string, more = {}) => ({ deviceId: name, name, host: `${hostOf(name)}.tail1234.ts.net`, current: false, offline: false, lastSeen: NOW - 60_000, ...more });
  const hostOf = (name: string) => name.toLowerCase().replaceAll(" ", "-");
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  /** Own PCs asked over a stand-in ssh, where each name leads to the PC with that id. */
  function network(ids: Record<string, string>, entries: Parameters<ReturnType<typeof createOwnHosts>>[1] = hosts) {
    const asked: string[] = [];
    let owner: string | null = "me";
    const signIn = (who: string | null) => { owner = who; };
    const own = createOwnHosts(60_000, () => owner, async (pc) => {
      asked.push(pc.name);
      if (ids[pc.name] !== pc.deviceId || pc.owner !== "me") throw new Error("another PC");
      return "";
    });
    const list = (devices: ReturnType<typeof pc>[]) => own(devices, entries, NOW);
    const ask = async (...devices: ReturnType<typeof pc>[]) => {
      for (const pc of list(devices)) void pc.ask();
      await settle();
      return checkedHosts(list(devices), null);
    };
    return { ids, asked, signIn, list, ask };
  }

  it("puts this PC first and names a host only for a PC that takes panes, with nothing said of one that does not", async () => {
    const devices = [
      pc("Work", { host: "work-box.tail1234.ts.net", load: received(64, NOW - 40_000, NOW + 600_000) }), pc("Laptop", { offline: true }), pc("New", { checking: true }),
      pc("Attic"), pc("Big Rig"), pc("Shed"), pc("Den"), pc("Home", { current: true, load: received(12, NOW - 4_000) }), pc("Gone", { lastSeen: 0 }),
    ];
    const { list } = network({ "big-rig": "Big Rig", work: "Work" });
    for (const own of list(devices)) if (own.name !== "shed") void own.ask();
    await settle();
    expect(pcLoadText(devices, NOW, { panes: 3, hosts, own: list(devices) }).split("\n")).toEqual([
      "PC load now. Each PC samples every 30 s: CPU is its average since the last sample, memory is in use of total.",
      "- Home (this PC): CPU 12%, memory 25% (8.0 of 32.0 GB), sampled 4s ago; 3 worker panes open from here",
      "- Work: CPU 64%, memory 25% (8.0 of 32.0 GB), received 40s ago; terminal_spawn host \"work\"",
      "- Laptop: offline",
      "- New: checking whether it is online",
      "- Attic: online, no recent load sample",
      "- Big Rig: online, no recent load sample; terminal_spawn host \"big-rig\"",
      "- Shed: online, no recent load sample; checking whether it takes panes",
      "- Den: online, no recent load sample",
      "- Gone: online, no recent load sample",
      "You may put Claude and Codex helpers on a PC with a terminal_spawn host, most of all when this one is busy. They run on the account that is Main in Wink there. Pick the lowest CPU and the most free memory. Panes without host run on this PC.",
    ]);
  });

  it("says panes run here when no other PC takes any, whatever is listed", async () => {
    const { list, ask } = network({});
    const devices = [pc("Home", { current: true }), pc("Attic"), pc("Work", { host: "work-box.tail1234.ts.net", offline: true })];
    const read = () => pcLoadText(devices, NOW, { hosts, own: list(devices) }).split("\n").slice(2);
    expect(read()).toEqual(["- Attic: online, no recent load sample; checking whether it takes panes", "- Work: offline", "Panes run on this PC."]);
    await ask(...devices);
    expect(read()).toEqual(["- Attic: online, no recent load sample", "- Work: offline", "Panes run on this PC."]);
    expect(pcLoadText([pc("Home", { current: true }), pc("Work")], NOW).split("\n").slice(2)).toEqual(["- Work: online, no recent load sample", "Panes run on this PC."]);
  });

  it("says everything runs here when no other PC is listed", () => {
    const text = pcLoadText([pc("Home", { current: true, load: received(5) })], NOW);
    expect(text).toContain("- Home (this PC): CPU 5%");
    expect(text).not.toContain("worker panes");
    expect(text.endsWith("No other PC is listed, so all work runs on this PC.")).toBe(true);
  });

  it("matches a full entry by its key, its ssh host or the PC's name, and only an enabled one", () => {
    const full = { enabled: true, root: "D:/w", account: "me@example.com" };
    expect(spawnHostFor({ name: "Work", host: "work.tail1234.ts.net" }, { work: full })).toBe("work");
    expect(spawnHostFor({ name: "Big Rig", host: "x1.tail1234.ts.net" }, { gpu: { ...full, ssh: "me@big-rig.lan" } })).toBe("gpu");
    for (const entry of [{ ...full, enabled: false }, { enabled: true }, { ...full, device: "den" }]) {
      expect(spawnHostFor({ name: "Den", host: "den.tail1234.ts.net" }, { den: entry })).toBeUndefined();
    }
  });

  it("counts an own PC without an entry only when its name leads to that very PC", async () => {
    const { ids, asked, ask } = network({ home: "a colleague's PC", studio: "studio-1", "example.org": "example.org" });
    const studio = pc("Studio", { deviceId: "studio-1" });
    const devices = [
      pc("Home"), studio, pc("studio", { deviceId: "studio-2", host: "x2.tail1234.ts.net" }), pc("example.org"), pc("MacBook"), pc("-oProxyCommand=calc"),
      pc("Here", { current: true }), pc("Laptop", { offline: true }), pc("New", { checking: true }), pc("Den"),
      pc("Signed Out", { lastSeen: NOW - 60_001 }),
    ];
    expect(await ask(...devices)).toEqual({ studio: { enabled: true, device: "studio-1" } });
    expect(asked).toEqual(["home", "studio", "studio", "macbook"]);
    expect(await ask({ ...studio, deviceId: "studio-3" })).toEqual({});
    ids.studio = "studio-3";
    expect(await ask({ ...studio, deviceId: "studio-3" })).toEqual({ studio: { enabled: true, device: "studio-3" } });
    expect(await ask({ ...studio, deviceId: "studio-3", offline: true })).toEqual({});
  });

  it("takes from an entry by hand the name to use, and from the own list which PC that is", async () => {
    const full = { enabled: true, root: "D:/w", account: "me@example.com" };
    const entries = { den: { enabled: true, ssh: "me@den-box", root: "D:/w" }, rig: { enabled: true, device: "Rig" }, shed: { enabled: true, device: "Attic" }, attic: full, gone: { enabled: true }, work: { enabled: false } };
    const { asked, ask } = network({ den: "Den", rig: "Rig", shed: "Shed", attic: "Attic", gone: "Gone", work: "Work" }, entries);
    const devices = ["Den", "Rig", "Shed", "Attic", "Work"].map((name) => pc(name));
    expect(await ask(...devices)).toEqual({ den: { ...entries.den, device: "Den" }, rig: entries.rig });
    entries.den = { ...entries.den, root: "D:/other" };
    expect(await ask(...devices)).toMatchObject({ den: { root: "D:/other" } });
    expect(asked).toEqual(["den", "rig", "den", "rig"]);
  });

  it("knows no own PC once this one is signed out, and asks anew for another person", async () => {
    const { asked, signIn, list, ask } = network({ studio: "Studio" });
    const devices = [pc("Studio")];
    expect(Object.keys(await ask(...devices))).toEqual(["studio"]);
    signIn(null);
    expect(list(devices)).toEqual([]);
    expect(await checkedHosts(list(devices), "studio")).toEqual({});
    signIn("someone else");
    expect(await checkedHosts(list(devices), "studio")).toEqual({});
    signIn("me");
    expect(list(devices)[0]!.opens).toBeUndefined();
    expect(asked).toEqual(["studio", "studio"]);
  });

  it("lets a start by name wait for the check that runs, asks once more after a no and drops a yes that no longer holds, but never pc_load", async () => {
    const asked: string[] = [];
    let answer = (_yes: boolean) => {};
    const list = createOwnHosts(60_000, () => "me", (own) => {
      asked.push(own.name);
      return new Promise((resolve, reject) => { answer = (yes) => yes ? resolve("") : reject(new Error("Command failed: ssh rig\nWarning: no post-quantum key exchange\r\nWink: another PC answers to this name\r\n")); });
    });
    const read = () => list([pc("Rig"), pc("Shed")], hosts, NOW);
    const start = (name: string) => checkedHosts(read(), name);
    void read()[0]!.ask();
    const waiting = start("rig");
    expect(asked).toEqual(["rig"]);
    answer(false);
    expect(await waiting).toEqual({ rig: { no: "No pane on rig: another PC answers to this name." } });
    const again = start("rig");
    expect(asked).toEqual(["rig", "rig"]);
    answer(true);
    expect(await again).toEqual({ rig: { enabled: true, device: "Rig" } });
    expect(await start("nobody")).toEqual(await again);
    expect(asked).toEqual(["rig", "rig"]);
    expect(await start("rig")).toEqual(await again);
    expect(asked).toEqual(["rig", "rig", "rig"]);
    answer(false);
    await settle();
    expect(await checkedHosts(read(), null)).toEqual({});
  });

  it("reads no hosts from a missing or broken remote-hosts.json", () => {
    const dir = temps.make(join(tmpdir(), "orbit-pc-load-"));
    expect(loadRemoteHosts(join(dir, "missing.json"))).toEqual({});
    writeFileSync(join(dir, "bad.json"), "[1]");
    expect(loadRemoteHosts(join(dir, "bad.json"))).toEqual({});
    writeFileSync(join(dir, "hosts.json"), JSON.stringify({ work: { enabled: true, ssh: "work", root: "C:\\w" }, odd: { enabled: "yes" } }));
    expect(loadRemoteHosts(join(dir, "hosts.json"))).toEqual({ work: { enabled: true, ssh: "work", root: "C:\\w" }, odd: {} });
  });
});
