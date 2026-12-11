// Each PC's CPU and memory load, sampled with os counters and carried in its presence record.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

export const PC_LOAD_MS = 30_000;
export const PC_LOAD_STALE_MS = 3 * 60_000;
const GB = 1024 ** 3;

export const pcLoadSchema = z.object({
  cpu: z.number().int().min(0).max(100),
  memUsed: z.number().int().nonnegative(),
  memTotal: z.number().int().positive(),
  at: z.number().int().nonnegative(),
});

export type PcLoad = z.infer<typeof pcLoadSchema>;
export type ReceivedPcLoad = PcLoad & { receivedAt: number };

const receiptSchema = z.object({ sample: z.string().optional(), receivedAt: z.number().optional(), offlineAt: z.number().optional() });
const receiptsSchema = z.record(z.string(), receiptSchema);

export function createPcLoadReceipts(dataDir: string) {
  const path = join(dataDir, "pc-load-receipts.json");
  let receipts: Map<string, z.infer<typeof receiptSchema>> | undefined;
  const read = () => {
    if (!receipts) {
      receipts = new Map();
      try {
        receipts = new Map(Object.entries(receiptsSchema.parse(JSON.parse(readFileSync(path, "utf8")))));
      } catch { /* The local mirror supplies the initial receipt. */ }
    }
    return receipts;
  };
  const save = (deviceId: string, receipt: z.infer<typeof receiptSchema>) => {
    const entries = read();
    entries.delete(deviceId);
    entries.set(deviceId, receipt);
    if (entries.size > 128) entries.delete(entries.keys().next().value!);
    try { writeFileAtomic(path, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 }); } catch { /* Keep the receipt in memory. */ }
  };
  const receive = (deviceId: string, load: PcLoad, mtimeMs: number, now: number): ReceivedPcLoad | undefined => {
    const sample = createHash("sha256").update(JSON.stringify(load)).digest("hex");
    const receipt = read().get(deviceId);
    let receivedAt = receipt?.sample === sample ? receipt.receivedAt : undefined;
    if (receivedAt === undefined) {
      // Drive writes a local file on download. Republishing presence can rewrite it without a new sample.
      receivedAt = Math.min(mtimeMs, now);
      save(deviceId, { ...receipt, sample, receivedAt });
    }
    if (receipt?.offlineAt !== undefined && receivedAt <= receipt.offlineAt) return undefined;
    const age = now - receivedAt;
    return age >= 0 && age < PC_LOAD_STALE_MS ? { ...load, receivedAt } : undefined;
  };
  const trackPresence = (recordSample: (deviceId: string, now: number) => void) => {
    let offline = new Set<string>();
    return (devices: readonly { deviceId: string; current: boolean; offline: boolean }[], now: number) => {
      const next = new Set<string>();
      for (const device of devices) {
        if (device.current || !device.offline) continue;
        const id = device.deviceId;
        next.add(id);
        if (!offline.has(id)) {
          // Keep the receipt for the mirrored sample even if only the roster was read.
          recordSample(id, now);
          save(id, { ...read().get(id), offlineAt: now });
        }
      }
      offline = next;
    };
  };
  return Object.assign(receive, { trackPresence });
}

type OsCounters = { cpus: typeof cpus; freemem: typeof freemem; totalmem: typeof totalmem };

function cpuTimes(list: ReturnType<typeof cpus>) {
  let busy = 0;
  let idle = 0;
  for (const { times } of list) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { busy, idle };
}

/** CPU is the share of busy time across all cores since the last sample. */
export function createPcLoadSampler(os: OsCounters = { cpus, freemem, totalmem }, now: () => number = Date.now) {
  let last = cpuTimes(os.cpus());
  let latest: PcLoad | undefined;
  return {
    sample(): PcLoad {
      const next = cpuTimes(os.cpus());
      const busy = next.busy - last.busy;
      const spent = busy + next.idle - last.idle;
      last = next;
      const total = Math.max(1, Math.round(os.totalmem()));
      latest = {
        cpu: spent > 0 ? Math.min(100, Math.max(0, Math.round((100 * busy) / spent))) : 0,
        memUsed: Math.min(total, Math.max(0, Math.round(total - os.freemem()))),
        memTotal: total,
        at: now(),
      };
      return latest;
    },
    latest: () => latest,
  };
}

const memoryPercent = (load: PcLoad) => Math.round((100 * load.memUsed) / load.memTotal);

const gb = (bytes: number) => (bytes / GB).toFixed(1);

function ago(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

// Only what names a host; the desktop app checks the rest when it opens a pane.
const remoteHostsSchema = z.record(z.string(), z.object({ enabled: z.boolean().optional(), ssh: z.string().optional() }).catch({})).catch({});
type RemoteHosts = z.infer<typeof remoteHostsSchema>;

/** The same file the desktop app reads for terminal_spawn hosts. */
export function loadRemoteHosts(file = join(homedir(), ".orbit", "remote-hosts.json")): RemoteHosts {
  try {
    return remoteHostsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

/** The terminal_spawn host that names this PC: an enabled remote-hosts.json entry whose name or ssh host matches its tailnet name or its own name. */
export function spawnHostFor(device: { name: string; host: string }, hosts: RemoteHosts): string | undefined {
  const names = new Set([device.host.split(".")[0]!, device.name.trim().toLowerCase().replace(/\s+/g, "-")]);
  return Object.entries(hosts).find(([key, entry]) => entry.enabled === true
    && [key, (entry.ssh ?? key).split("@").pop()!.split(".")[0]!].some((name) => names.has(name.toLowerCase())))?.[0];
}

type LoadRow = { name: string; host: string; current: boolean; offline: boolean; checking?: boolean; load?: ReceivedPcLoad };

/** The pc_load tool's answer: every listed PC, this one first. */
export function pcLoadText(devices: LoadRow[], now: number, options: { panes?: number; hosts?: RemoteHosts } = {}) {
  const line = (device: LoadRow) => {
    const name = `${device.name}${device.current ? " (this PC)" : ""}`;
    if (!device.current && device.offline) return `- ${name}: offline`;
    if (!device.current && device.checking) return `- ${name}: checking whether it is online`;
    const load = device.load;
    const sample = load
      ? `CPU ${load.cpu}%, memory ${memoryPercent(load)}% (${gb(load.memUsed)} of ${gb(load.memTotal)} GB), ${device.current ? "sampled" : "received"} ${ago(now - load.receivedAt)} ago`
      : "online, no recent load sample";
    const where = device.current
      ? (options.panes !== undefined ? `; ${options.panes} worker panes open from here` : "")
      : (() => {
        const host = spawnHostFor(device, options.hosts ?? {});
        return host ? `; terminal_spawn host "${host}"` : "; not in remote-hosts.json, so terminal_spawn cannot reach it";
      })();
    return `- ${name}: ${sample}${where}`;
  };
  const rows = [...devices].sort((a, b) => Number(b.current) - Number(a.current));
  return [
    `PC load now. Each PC samples every ${PC_LOAD_MS / 1000} s: CPU is its average since the last sample, memory is in use of total.`,
    ...rows.map(line),
    rows.some((device) => !device.current)
      ? "Put heavy work on the online PC with the lowest CPU and the most free memory. Panes without host run on this PC."
      : "No other PC is listed, so all work runs on this PC.",
  ].join("\n");
}
