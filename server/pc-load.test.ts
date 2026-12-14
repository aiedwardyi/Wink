import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { DEVICE_DIR, listDevices, recordDeviceLoad, writeDeviceRecord } from "./device-sync.ts";
import { createPcLoadReceipts, createPcLoadSampler, loadRemoteHosts, PC_LOAD_STALE_MS, pcLoadText, spawnHostFor, type PcLoad } from "./pc-load.ts";
import { soonAfterWake, wakeClock } from "./pc-wake.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

const GB = 1024 ** 3;
const NOW = 1_800_000_000_000;
const core = (busy: number, idle: number) => ({ model: "cpu", speed: 1, times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
const load = (cpu: number, at = NOW): PcLoad => ({ cpu, memUsed: 8 * GB, memTotal: 32 * GB, at });
const received = (cpu: number, receivedAt = NOW, at = receivedAt) => ({ ...load(cpu, at), receivedAt });

describe("pc load sampler", () => {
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

  it("puts this PC first, names each other PC's terminal_spawn host, and says where heavy work goes", () => {
    const text = pcLoadText([
      { name: "Work", host: "work-box.tail1234.ts.net", current: false, offline: false, load: received(64, NOW - 40_000, NOW + 600_000) },
      { name: "Laptop", host: "laptop.tail1234.ts.net", current: false, offline: true },
      { name: "Den", host: "den.tail1234.ts.net", current: false, offline: false, checking: true },
      { name: "Attic", host: "attic.tail1234.ts.net", current: false, offline: false },
      { name: "Home", host: "home.tail1234.ts.net", current: true, offline: false, load: received(12, NOW - 4_000) },
    ], NOW, { panes: 3, hosts });
    expect(text.split("\n")).toEqual([
      "PC load now. Each PC samples every 30 s: CPU is its average since the last sample, memory is in use of total.",
      "- Home (this PC): CPU 12%, memory 25% (8.0 of 32.0 GB), sampled 4s ago; 3 worker panes open from here",
      "- Work: CPU 64%, memory 25% (8.0 of 32.0 GB), received 40s ago; terminal_spawn host \"work\"",
      "- Laptop: offline",
      "- Den: checking whether it is online",
      "- Attic: online, no recent load sample; not in remote-hosts.json, so terminal_spawn cannot reach it",
      "Put heavy work on the online PC with the lowest CPU and the most free memory. Panes without host run on this PC.",
    ]);
  });

  it("says everything runs here when no other PC is listed", () => {
    const text = pcLoadText([{ name: "Home", host: "", current: true, offline: false, load: received(5) }], NOW);
    expect(text).toContain("- Home (this PC): CPU 5%");
    expect(text).not.toContain("worker panes");
    expect(text.endsWith("No other PC is listed, so all work runs on this PC.")).toBe(true);
  });

  it("matches a host by its key, its ssh host or the PC's name, and only an enabled one", () => {
    expect(spawnHostFor({ name: "Work", host: "work.tail1234.ts.net" }, { work: { enabled: true } })).toBe("work");
    expect(spawnHostFor({ name: "Big Rig", host: "x1.tail1234.ts.net" }, { gpu: { enabled: true, ssh: "me@big-rig.lan" } })).toBe("gpu");
    expect(spawnHostFor({ name: "Den", host: "den.tail1234.ts.net" }, { den: { enabled: false } })).toBeUndefined();
  });

  it("reads no hosts from a missing or broken remote-hosts.json", () => {
    const dir = temps.make(join(tmpdir(), "orbit-pc-load-"));
    expect(loadRemoteHosts(join(dir, "missing.json"))).toEqual({});
    writeFileSync(join(dir, "bad.json"), "[1]");
    expect(loadRemoteHosts(join(dir, "bad.json"))).toEqual({});
    writeFileSync(join(dir, "hosts.json"), JSON.stringify({ work: { enabled: true, ssh: "work", root: "C:\\w" }, odd: { enabled: "yes" } }));
    expect(loadRemoteHosts(join(dir, "hosts.json"))).toEqual({ work: { enabled: true, ssh: "work" }, odd: {} });
  });
});
