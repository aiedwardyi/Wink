// Each PC's CPU and memory load, sampled with OS counters.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { memoryReader, type MemorySource } from "../electron/available-memory.mjs";
import { fullEntry, hostRefusal, remoteHost, remoteSshArgs } from "../electron/terminal-remote.mjs";
import { PC_LOAD_MS, PC_LOAD_STALE_MS } from "../shared/pc-load.ts";
import { writeFileAtomic } from "./atomic.ts";
import { answerOf } from "./machine-id.ts";
import { awakeInterval } from "./pc-wake.ts";
import { deviceSharedKey, seatKey } from "./rooms/seat-key.ts";

export { PC_LOAD_MS, PC_LOAD_STALE_MS } from "../shared/pc-load.ts";
const GB = 1024 ** 3;

const sessionSchema = z.string().regex(/^[0-9a-f]{16}$/);
const seqSchema = z.number().int().positive();

export const pcLoadHealthSchema = z.object({
  session: sessionSchema,
  sampleSeq: seqSchema,
  sampleAgeMs: z.number().int().nonnegative(),
});

export const pcLoadSchema = z.object({
  cpu: z.number().int().min(0).max(100),
  memUsed: z.number().int().nonnegative(),
  memTotal: z.number().int().positive(),
  at: z.number().int().nonnegative(),
  session: sessionSchema.optional(),
  seq: seqSchema.optional(),
});

export type PcLoad = z.infer<typeof pcLoadSchema>;
type PcLoadSample = PcLoad & { session: string; seq: number };
export type ReceivedPcLoad = PcLoad & { receivedAt: number };

export const PC_LOAD_PROOF_HEADER = "x-wink-pc-load";
const loadProof = /^([A-Za-z0-9][A-Za-z0-9._-]{0,95})\.([a-f0-9]{32})\.([a-f0-9]{64})$/;

export function createPcLoadPeerAuth(dataDir: string) {
  const mac = (peerKey: string, host: string, claim: string) => {
    const key = deviceSharedKey(dataDir, peerKey, "wink pc load v1");
    return createHmac("sha256", key).update(`${host}\n${claim}`).digest();
  };
  return {
    publicKey() {
      try { return seatKey(dataDir); }
      catch { return undefined; }
    },
    headers(deviceId: string, host: string, peerKey: string) {
      const claim = `${deviceId}.${randomBytes(16).toString("hex")}`;
      try { return { [PC_LOAD_PROOF_HEADER]: `${claim}.${mac(peerKey, host, claim).toString("hex")}` }; }
      catch { return undefined; }
    },
    verifies(header: string, host: string, findPeerKey: (deviceId: string) => string | undefined) {
      const match = loadProof.exec(header);
      if (!match) return false;
      const [, deviceId, nonce, signature] = match;
      const key = findPeerKey(deviceId);
      if (!key) return false;
      try { return timingSafeEqual(Buffer.from(signature, "hex"), mac(key, host, `${deviceId}.${nonce}`)); }
      catch { return false; }
    },
  };
}

const receiptSchema = z.object({ seq: seqSchema, receivedAt: z.number() });
const receiptsSchema = z.record(z.string(), receiptSchema);

export function createPcLoadReceipts(dataDir: string) {
  const path = join(dataDir, "pc-load-receipts.json");
  let receipts: Map<string, z.infer<typeof receiptSchema>> | undefined;
  const read = () => {
    if (!receipts) {
      receipts = new Map();
      try {
        receipts = new Map(Object.entries(receiptsSchema.parse(JSON.parse(readFileSync(path, "utf8")))));
      } catch { /* Start with the next observed sample. */ }
    }
    return receipts;
  };
  return (deviceId: string, load: PcLoad, now: number): ReceivedPcLoad | undefined => {
    if (load.session === undefined || load.seq === undefined) return undefined;
    const entries = read();
    const key = `${deviceId}:${load.session}`;
    const previous = entries.get(key);
    if (previous && load.seq < previous.seq) return undefined;
    const receivedAt = previous?.seq === load.seq ? previous.receivedAt : now;
    if (previous?.seq !== load.seq) {
      entries.delete(key);
      entries.set(key, { seq: load.seq, receivedAt });
      if (entries.size > 128) entries.delete(entries.keys().next().value!);
      try { writeFileAtomic(path, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 }); } catch { /* Keep the receipt in memory. */ }
    }
    const age = now - receivedAt;
    return age >= 0 && age < PC_LOAD_STALE_MS ? { ...load, receivedAt } : undefined;
  };
}

type OsCounters = { cpus: typeof cpus; freemem?: typeof freemem; totalmem: typeof totalmem; memory?: MemorySource };

function cpuDelta(previous: ReturnType<typeof cpus>, current: ReturnType<typeof cpus>) {
  if (previous.length !== current.length) return undefined;
  let busy = 0;
  let idle = 0;
  for (const [index, { times }] of current.entries()) {
    const before = previous[index].times;
    const user = times.user - before.user;
    const nice = times.nice - before.nice;
    const sys = times.sys - before.sys;
    const irq = times.irq - before.irq;
    const idleDelta = times.idle - before.idle;
    if (user < 0 || nice < 0 || sys < 0 || irq < 0 || idleDelta < 0) return undefined;
    busy += user + nice + sys + irq;
    idle += idleDelta;
  }
  return { busy, idle };
}

/** CPU is the share of busy time across all cores since the last sample. */
export function createPcLoadSampler(os: OsCounters = { cpus, totalmem }, now: () => number = Date.now, monotonicNow = () => performance.now()) {
  const free = memoryReader(os.freemem, os.memory);
  let last = os.cpus();
  let lastAt = now();
  let latest: PcLoadSample | undefined;
  let sampledAt = 0;
  let session = randomBytes(8).toString("hex");
  const sequenceStart = () => randomInt(1, 2 ** 32);
  let seq = sequenceStart();
  const age = () => Math.max(0, Math.round(monotonicNow() - sampledAt));
  return {
    sample(): PcLoadSample | undefined {
      const at = now();
      const next = os.cpus();
      const delta = awakeInterval(lastAt, at, PC_LOAD_MS) ? cpuDelta(last, next) : undefined;
      last = next;
      lastAt = at;
      latest = undefined;
      if (!delta) {
        session = randomBytes(8).toString("hex");
        seq = sequenceStart();
        return;
      }
      const spent = delta.busy + delta.idle;
      if (spent <= 0) return;
      const total = Math.max(1, Math.round(os.totalmem()));
      latest = {
        cpu: Math.round((100 * delta.busy) / spent),
        memUsed: Math.min(total, Math.max(0, Math.round(total - free()))),
        memTotal: total,
        at, session, seq: ++seq,
      };
      sampledAt = monotonicNow();
      return latest;
    },
    latest: () => latest,
    sampleAgeMs: age,
    health: () => latest && { session, sampleSeq: seq, sampleAgeMs: age() },
  };
}

const memoryPercent = (load: PcLoad) => Math.round((100 * load.memUsed) / load.memTotal);

const gb = (bytes: number) => (bytes / GB).toFixed(1);

function ago(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

// Only what names a host; the desktop app checks the rest when it opens a pane.
const remoteHostsSchema = z.record(z.string(), z.object({ enabled: z.boolean().optional(), ssh: z.string().optional() }).passthrough().catch({})).catch({});
type RemoteHosts = z.infer<typeof remoteHostsSchema>;

/** The same file the desktop app reads for terminal_spawn hosts. */
export function loadRemoteHosts(file = join(homedir(), ".orbit", "remote-hosts.json")): RemoteHosts {
  try {
    return remoteHostsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

const hostName = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "-");

/** The remote-hosts.json entries that name this PC: their name or ssh host matches its tailnet name or its own name. */
function hostEntries(device: { name: string; host: string }, hosts: RemoteHosts) {
  const names = new Set([device.host.split(".")[0]!, hostName(device.name)]);
  return Object.entries(hosts).filter(([key, entry]) => [key, (entry.ssh ?? key).split("@").pop()!.split(".")[0]!].some((name) => names.has(name.toLowerCase())));
}

export function spawnHostFor(device: { name: string; host: string }, hosts: RemoteHosts): string | undefined {
  return hostEntries(device, hosts).find(([, entry]) => entry.enabled === true && fullEntry(entry))?.[0];
}

type LoadRow = { deviceId: string; name: string; host: string; current: boolean; offline: boolean; checking?: boolean; load?: ReceivedPcLoad };

/** An own PC that no full entry names. It takes panes once ssh leads to that very PC with `owner` signed in to Wink there, else `no` is what its guard said. */
type OwnHost = { name: string; deviceId: string; owner: string; entry: RemoteHosts[string]; opens?: boolean; no?: string; ask(): Promise<void> };
const hostsOf = (own: readonly Omit<OwnHost, "ask">[]) => Object.fromEntries(own.map((pc) => [pc.name, { ...pc.entry, device: pc.deviceId }]));
const askOverSsh = async (pc: Omit<OwnHost, "ask">) => answerOf("ssh", remoteSshArgs({ ...remoteHost(pc.name, hostsOf([pc])), owner: pc.owner }, []), 12_000);

function ownHost(host: Omit<OwnHost, "ask">, ask: typeof askOverSsh): OwnHost {
  let running: Promise<void> | undefined;
  const pc: OwnHost = { ...host, ask: () => running ??= ask(host).then(() => ({ opens: true, no: undefined }), (error) => ({ opens: false, no: hostRefusal(host.name, String(error)) })).then((answer) => {
    Object.assign(pc, answer);
    running = undefined;
  }) };
  return pc;
}

/** Lists them for the person signed in here, keeps what each has answered and forgets it when that PC goes away or anything about it changes. */
export function createOwnHosts(staleMs: number, signedIn: () => string | null, ask = askOverSsh) {
  let own: OwnHost[] = [];
  return (devices: readonly (LoadRow & { lastSeen: number })[], hosts: RemoteHosts, now: number) => {
    const owner = signedIn();
    // A signed-out PC still answers on the tailnet, but its record goes stale.
    own = !owner ? [] : devices.filter((device) => !device.current && !device.offline && !device.checking && now - device.lastSeen <= staleMs).flatMap((device) => {
      const entries = hostEntries(device, hosts);
      if (!entries.length && /^\w[\w-]{0,63}$/.test(hostName(device.name))) entries.push([hostName(device.name), { enabled: true }]);
      return entries.filter(([, entry]) => entry.enabled && !fullEntry(entry) && (entry.device ?? device.deviceId) === device.deviceId)
        .map(([name, entry]) => ({ name, entry, deviceId: device.deviceId, owner }));
    }).map((host) => own.find((pc) => pc.name === host.name && pc.deviceId === host.deviceId && pc.owner === owner && isDeepStrictEqual(pc.entry, host.entry)) ?? ownHost(host, ask));
    return own;
  };
}

/** Those that take panes, as remote-hosts.json entries, and why the named one does not. A start by name has its PC asked again, and waits for that when there is no yes yet. */
export async function checkedHosts(own: readonly OwnHost[], name: string | null) {
  const named = own.filter((pc) => pc.name === name);
  const asked = Promise.all(named.map((pc) => pc.ask()));
  if (!named.some((pc) => pc.opens)) await asked;
  const refused = named.flatMap((pc) => pc.no ? [[pc.name, { no: pc.no }] as const] : []);
  return { ...Object.fromEntries(refused), ...hostsOf(own.filter((pc) => pc.opens)) };
}

/** The pc_load tool's answer: every listed PC, this one first. Without hosts this PC opens panes nowhere else. */
export function pcLoadText(devices: LoadRow[], now: number, { panes, hosts = {}, own = [] }: { panes?: number; hosts?: RemoteHosts; own?: readonly OwnHost[] } = {}) {
  const paneHost = (device: LoadRow) => device.current || device.offline || device.checking ? undefined
    : spawnHostFor(device, hosts) ?? own.find((pc) => pc.opens && pc.deviceId === device.deviceId)?.name;
  const line = (device: LoadRow) => {
    const name = `${device.name}${device.current ? " (this PC)" : ""}`;
    if (!device.current && device.offline) return `- ${name}: offline`;
    if (!device.current && device.checking) return `- ${name}: checking whether it is online`;
    const load = device.load;
    const sample = load
      ? `CPU ${load.cpu}%, memory ${memoryPercent(load)}% (${gb(load.memUsed)} of ${gb(load.memTotal)} GB), ${device.current ? "sampled" : "received"} ${ago(now - load.receivedAt)} ago`
      : "online, no recent load sample";
    const host = paneHost(device);
    const where = device.current
      ? (panes !== undefined ? `; ${panes} worker panes open from here` : "")
      : host ? `; terminal_spawn host "${host}"`
      : own.some((pc) => pc.opens === undefined && pc.deviceId === device.deviceId) ? "; checking whether it takes panes" : "";
    return `- ${name}: ${sample}${where}`;
  };
  const rows = [...devices].sort((a, b) => Number(b.current) - Number(a.current));
  return [
    `PC load now. Each PC samples every ${PC_LOAD_MS / 1000} s: CPU is its average since the last sample, memory is in use of total.`,
    ...rows.map(line),
    !rows.some((device) => !device.current) ? "No other PC is listed, so all work runs on this PC."
      : rows.some(paneHost) ? "You may put Claude and Codex helpers on a PC with a terminal_spawn host, most of all when this one is busy. They run on the account that is Main in Wink there. Pick the lowest CPU and the most free memory. Panes without host run on this PC."
      : "Panes run on this PC.",
  ].join("\n");
}
