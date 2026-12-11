import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { PC_LOAD_STALE_MS } from "../shared/pc-load.ts";
import { DEVICE_DIR, listDevices, writeDeviceRecord } from "./device-sync.ts";
import { createPcLoadSampler, loadRemoteHosts, pcLoadText, spawnHostFor, type PcLoad } from "./pc-load.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

const GB = 1024 ** 3;
const NOW = 1_800_000_000_000;
const core = (busy: number, idle: number) => ({ model: "cpu", speed: 1, times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
const load = (cpu: number, at = NOW): PcLoad => ({ cpu, memUsed: 8 * GB, memTotal: 32 * GB, at });

describe("pc load sampler", () => {
  it("reads CPU as the busy share of every core since the last sample, and memory as in use of total", () => {
    const ticks = [[core(100, 900), core(100, 900)], [core(400, 1_000), core(100, 1_600)]];
    let free = 24 * GB;
    let at = NOW;
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift() ?? [], freemem: () => free, totalmem: () => 32 * GB }, () => at);
    expect(sampler.latest()).toBeUndefined();
    at += 30_000;
    // 300 busy of 1,100 spent: 27%.
    expect(sampler.sample()).toEqual({ cpu: 27, memUsed: 8 * GB, memTotal: 32 * GB, at: NOW + 30_000 });
    free = 0;
    expect(sampler.latest()?.cpu).toBe(27);
    expect(sampler.sample()).toMatchObject({ cpu: 0, memUsed: 32 * GB });
  });

  it("stays within 0 to 100 when a core comes or goes between samples", () => {
    const ticks = [[core(100, 1_000)], [core(200, 950)], [core(200, 100)]];
    const sampler = createPcLoadSampler({ cpus: () => ticks.shift()!, freemem: () => GB, totalmem: () => 2 * GB });
    expect(sampler.sample().cpu).toBe(100);
    expect(sampler.sample().cpu).toBe(0);
  });

  it("costs well under a millisecond per sample on this machine", () => {
    const sampler = createPcLoadSampler();
    const start = performance.now();
    for (let i = 0; i < 100; i++) sampler.sample();
    expect((performance.now() - start) / 100).toBeLessThan(1);
    const sample = sampler.sample();
    expect(sample.cpu).toBeGreaterThanOrEqual(0);
    expect(sample.memUsed).toBeLessThanOrEqual(sample.memTotal);
  });
});

describe("pc load in the presence record", () => {
  it("lists a fresh sample and drops one a lagging record still carries", () => {
    const folder = temps.make(join(tmpdir(), "orbit-pc-load-"));
    writeDeviceRecord(folder, { deviceId: "home", name: "Home", host: "home.tail1234.ts.net", load: load(12) }, NOW);
    writeDeviceRecord(folder, { deviceId: "work", name: "Work", host: "work.tail1234.ts.net", load: load(40, NOW - PC_LOAD_STALE_MS - 1) }, NOW);
    expect(listDevices(folder, "home", NOW + 10_000).map((device) => [device.deviceId, device.load?.cpu])).toEqual([["home", 12], ["work", undefined]]);
  });

  it("keeps a record whose load it cannot read, without the load", () => {
    const folder = temps.make(join(tmpdir(), "orbit-pc-load-"));
    mkdirSync(join(folder, DEVICE_DIR), { recursive: true });
    writeFileSync(join(folder, DEVICE_DIR, "work.json"), JSON.stringify({ deviceId: "work", name: "Work", host: "work.tail1234.ts.net", lastSeen: NOW, load: { cpu: "busy" } }));
    expect(listDevices(folder, "home", NOW)).toMatchObject([{ deviceId: "work", load: undefined, offline: false }]);
  });
});

describe("pc_load text", () => {
  const hosts = { work: { enabled: true, ssh: "me@work-box" }, den: { enabled: false } };

  it("puts this PC first, names each other PC's terminal_spawn host, and says where heavy work goes", () => {
    const text = pcLoadText([
      { name: "Work", host: "work-box.tail1234.ts.net", current: false, offline: false, load: load(64, NOW - 40_000) },
      { name: "Laptop", host: "laptop.tail1234.ts.net", current: false, offline: true },
      { name: "Den", host: "den.tail1234.ts.net", current: false, offline: false, checking: true },
      { name: "Attic", host: "attic.tail1234.ts.net", current: false, offline: false },
      { name: "Home", host: "home.tail1234.ts.net", current: true, offline: false, load: load(12, NOW - 4_000) },
    ], NOW, { panes: 3, hosts });
    expect(text.split("\n")).toEqual([
      "PC load now. Each PC samples every 30 s: CPU is its average since the last sample, memory is in use of total.",
      "- Home (this PC): CPU 12%, memory 25% (8.0 of 32.0 GB), sampled 4s ago; 3 worker panes open from here",
      "- Work: CPU 64%, memory 25% (8.0 of 32.0 GB), sampled 40s ago; terminal_spawn host \"work\"",
      "- Laptop: offline",
      "- Den: checking whether it is online",
      "- Attic: online, no recent load sample; not in remote-hosts.json, so terminal_spawn cannot reach it",
      "Put heavy work on the online PC with the lowest CPU and the most free memory. Panes without host run on this PC.",
    ]);
  });

  it("says everything runs here when no other PC is listed", () => {
    const text = pcLoadText([{ name: "Home", host: "", current: true, offline: false, load: load(5) }], NOW);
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
