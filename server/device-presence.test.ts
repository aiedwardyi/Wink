import { afterEach, expect, it, vi } from "vitest";
import type { DeviceListItem } from "./device-sync.ts";
import { createDevicePresence, loadScope, retainedLoadKey } from "./device-presence.ts";
import { PC_LOAD_MS, PC_LOAD_STALE_MS } from "./pc-load.ts";

const pc = (deviceId: string, extra: Partial<DeviceListItem> = {}): DeviceListItem => ({
  deviceId, name: deviceId, host: `${deviceId}.tail1234.ts.net`, lastSeen: 0, current: false, offline: false, ...extra,
});
const local = "home.tail1234.ts.net";
const session = "0123456789abcdef";
const liveHealth = { app: "openmausbot", session, sampleSeq: 101, sampleAgeMs: 1_000 };
afterEach(() => vi.useRealTimers());

it("reports unknown at launch, then each PC as soon as its health settles", async () => {
  const resolvers = new Map<string, (value: Response) => void>();
  const request = vi.fn((url: string) => new Promise<Response>((done) => resolvers.set(new URL(url).hostname, done)));
  const presence = createDevicePresence(request as typeof fetch);
  const items = [pc("home", { current: true }), pc("work", { offline: true, checking: true }), pc("laptop")];
  expect(presence(items, local).map(({ checking }) => checking)).toEqual([false, true, true]);
  resolvers.get("work.tail1234.ts.net")!(Response.json(liveHealth));
  await vi.waitFor(() => expect(presence(items, local)[1]).toMatchObject({ offline: false, checking: false }));
  expect(presence(items, local)[2].checking).toBe(true);
  resolvers.get("laptop.tail1234.ts.net")!(Response.json({}, { status: 503 }));
  await vi.waitFor(() => expect(presence(items, local)[2]).toMatchObject({ offline: true, checking: false }));
  expect(request).toHaveBeenCalledTimes(2);
});

it("allows normal sync lag, then advances the floor when a sample has landed since the last failure", async () => {
  let clock = 0;
  let answer = () => Response.json(liveHealth);
  const request = vi.fn(async () => answer());
  const presence = createDevicePresence(request, () => clock);
  const work = pc("work");
  const sample = (seq: number) => ({ session, seq, cpu: 12, memUsed: 1, memTotal: 2, at: 0 });
  const allows = (seq: number) => presence.allowsLoad(work.host, local, sample(seq));
  const revision = () => presence.barrier(work.host, local)?.revision;
  presence([work], local);
  await vi.waitFor(() => expect(allows(100)).toBe(true));
  const initial = revision();
  clock = 2_000;
  answer = () => Response.json({ ...liveHealth, sampleSeq: 102 });
  presence([work], local);
  await vi.waitFor(() => expect(presence.barrier(work.host, local)?.sampleSeq).toBe(102));
  expect(allows(101)).toBe(true);
  expect(revision()).toBe(initial);
  expect(allows(96)).toBe(false);
  expect(presence.allowsLoad(work.host, undefined, sample(102))).toBeFalsy();

  clock = 4_000;
  answer = () => Response.json({}, { status: 503 });
  presence([work], local);
  await vi.waitFor(() => expect(allows(101)).toBeFalsy());
  clock = 6_000;
  answer = () => Response.json({ ...liveHealth, sampleSeq: 103 });
  presence([work], local);
  await vi.waitFor(() => expect(allows(103)).toBe(true));
  expect(allows(102)).toBe(false);
  expect(revision()).not.toBe(initial);
});

it("rechecks an offline PC, preserves live presence through Drive catch-up and uses its new name", async () => {
  let clock = 0;
  const request = vi.fn().mockRejectedValue(new Error("offline"));
  const presence = createDevicePresence(request, () => clock);
  let items = [pc("home", { current: true }), pc("work", { checking: true })];
  presence(items, local);
  await vi.waitFor(() => expect(presence(items, local)[1].offline).toBe(true));
  clock = 2_000;
  request.mockResolvedValue(Response.json({ app: "openmausbot" }));
  items = [items[0], { ...items[1], name: "Studio", offline: true }];
  presence(items, local);
  await vi.waitFor(() => expect(presence(items, local)[1]).toMatchObject({ name: "Studio", checking: false, offline: false }));
});

it("sends plain health probes until presence is confirmed and after a failure", async () => {
  let clock = 0;
  const offline = () => Response.json({}, { status: 503 });
  let answer = offline;
  const request = vi.fn(async (..._args: Parameters<typeof fetch>) => answer());
  const headers = { "x-wink-pc-load": "proof" };
  const presence = createDevicePresence(request, () => clock, () => headers);
  const read = () => presence([pc("work", { offline: true, loadKey: "key" })], local)[0];
  const probe = async () => {
    clock += 2_000;
    read();
    await new Promise<void>((settled) => setImmediate(settled));
  };
  await probe();
  expect(read().offline).toBe(true);
  await probe();
  expect(request.mock.calls.map(([, init]) => init?.headers)).toEqual([undefined, undefined]);
  answer = () => Response.json(liveHealth);
  await probe();
  expect(read().offline).toBe(false);
  expect(request.mock.lastCall?.[1]?.headers).toBeUndefined();

  answer = offline;
  await probe();
  expect(request.mock.lastCall?.[1]?.headers).toEqual(headers);
  expect(read().offline).toBe(true);
  await probe();
  expect(request.mock.lastCall?.[1]?.headers).toBeUndefined();
});

it.each([600_000, -600_000])("rejects a delayed sample from a session that started before the outage (clock offset %s)", async (skew) => {
  let clock = 0;
  let answer = Response.json(liveHealth);
  const presence = createDevicePresence(vi.fn(async () => answer), () => clock);
  const work = pc("work");
  const read = () => presence([work], local)[0];
  read();
  await vi.waitFor(() => expect(read().checking).toBe(false));
  clock = 2_000;
  answer = Response.json({}, { status: 503 });
  read();
  await vi.waitFor(() => expect(read().offline).toBe(true));
  clock = 4_000;
  const session = "f0123456789abcde";
  answer = Response.json({ ...liveHealth, session, sampleSeq: 102, sampleAgeMs: 2_100 });
  read();
  await vi.waitFor(() => expect(read().offline).toBe(false));
  const delayed = { session, seq: 102, cpu: 86, memUsed: 76, memTotal: 100, at: 1_001_900 + skew };
  expect(presence.allowsLoad(work.host, local, delayed)).toBe(false);
  expect(presence.allowsLoad(work.host, local, { ...delayed, seq: 103, at: 1_004_000 + skew })).toBe(true);
});

it("does not probe relay hosts, unknown tailnets or another tailnet", () => {
  const request = vi.fn();
  const presence = createDevicePresence(request);
  const items = [pc("relay", { host: "aaaaaaaaaaaaaaaa.wink.test" }), pc("other", { host: "work.other.ts.net" })];
  expect(presence(items, local)).toEqual(items);
  expect(presence([pc("work")], undefined)).toEqual([pc("work")]);
  expect(request).not.toHaveBeenCalled();
});

it("only keeps this PC's own previously published key during host detection", () => {
  const own = pc("home", { current: true, loadKey: "prior" });
  const key = vi.fn(() => "prior");
  expect(retainedLoadKey(undefined, key)).toBeUndefined();
  expect(retainedLoadKey({ ...own, loadKey: undefined }, key)).toBeUndefined();
  expect(retainedLoadKey({ ...own, relayHost: own.host }, key)).toBeUndefined();
  expect(key).not.toHaveBeenCalled();
  expect(retainedLoadKey(own, key)).toBe("prior");
  expect(retainedLoadKey(own, () => "rotated")).toBeUndefined();
});

it("limits outbound load checks to confirmed, synced peers when local Serve is unavailable", async () => {
  const home = pc("home", { current: true, loadKey: "own" });
  const work = pc("work", { loadKey: "peer" });
  const keyed = { loadKey: "other" };
  const items = [home, work, pc("legacy"), pc("checking", { ...keyed, checking: true }), pc("offline", { ...keyed, offline: true }),
    pc("foreign", { ...keyed, host: "foreign.other.ts.net" }), pc("relay", { ...keyed, host: "aaaaaaaaaaaaaaaa.wink.test" })];
  const setup = { state: "error" as const, backendState: "Running", pcs: items };
  const request = vi.fn(async () => Response.json(liveHealth));
  const presence = createDevicePresence(request, undefined, () => ({ proof: "signed" }));
  for (const state of ["disabled", "checking", "missing", "serve-disabled", "not-running"] as const) {
    expect(loadScope(undefined, { ...setup, state }, items)).toBeUndefined();
  }
  expect(loadScope(undefined, { ...setup, backendState: "Stopped" }, items)).toBeUndefined();
  expect(loadScope(undefined, setup, [work])).toBeUndefined();
  const roster = [...items, pc("undiscovered", keyed)];
  const scope = loadScope(undefined, setup, roster);
  expect(scope).toEqual(new Set([work.host]));
  expect(await presence.refreshLoads(roster, scope)).toEqual([{ ...home, checking: false }, ...roster.slice(1)]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(presence.liveLoad(work.host, scope)).toBeUndefined();
});

it("withholds a pre-disconnect sample when discovery finds the same PC again", async () => {
  let clock = 0;
  const home = pc("home", { current: true, loadKey: "own" });
  const work = pc("work", { loadKey: "peer" });
  const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => {
    const seq = clock < PC_LOAD_MS ? 101 : 102;
    const sampleAgeMs = clock % PC_LOAD_MS;
    const load = options?.headers ? { session, seq, at: clock - sampleAgeMs, cpu: 8, memUsed: 1, memTotal: 2 } : undefined;
    return Response.json({ ...liveHealth, sampleAgeMs, sampleSeq: seq, load });
  });
  const presence = createDevicePresence(request, () => clock, () => ({ proof: "signed" }));
  const read = async (at: number, pcs: DeviceListItem[]) => {
    clock = at;
    const scope = loadScope(undefined, { state: "error", backendState: "Running", pcs }, [home, work]);
    await presence.refreshLoads([home, work], scope);
    return presence.liveLoad(work.host, scope)?.sample.seq;
  };
  expect(await read(0, [work])).toBe(101);
  expect(await read(10_000, [])).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  expect(await read(20_000, [work])).toBeUndefined();
  expect(await read(PC_LOAD_MS, [work])).toBe(102);
});

it.each([Response.json({ app: "other" }), Response.json(null), new Response("not json")])("rejects a non-Wink health answer", async (response) => {
  const presence = createDevicePresence(vi.fn().mockResolvedValue(response));
  const items = [pc("work")];
  presence(items, local);
  await vi.waitFor(() => expect(presence(items, local)[0].offline).toBe(true));
});

it.each([false, true])("returns the current signed sample across a plain probe (pending: %s)", async (pending) => {
  let clock = 0;
  let finish!: () => void;
  const work = pc("work", { loadKey: "key" });
  const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => {
    const seq = clock < PC_LOAD_MS ? 101 : 102;
    const load = options?.headers ? { session, seq, at: clock, cpu: seq - 100, memUsed: 1, memTotal: 2 } : undefined;
    const body = { ...liveHealth, sampleSeq: seq, sampleAgeMs: clock % PC_LOAD_MS, load };
    if (pending && clock === PC_LOAD_MS - 500) await new Promise<void>((resolve) => { finish = resolve; });
    return Response.json(body);
  });
  const presence = createDevicePresence(request, () => clock, () => ({ proof: "signed" }));
  await presence.refreshLoads([work], local);
  expect(presence.liveLoad(work.host, local)?.sample.seq).toBe(101);
  clock = PC_LOAD_MS - 500;
  presence([work], local);
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock = PC_LOAD_MS;
  const snapshot = presence.refreshLoads([work], local);
  if (pending) finish();
  await snapshot;
  expect(presence.liveLoad(work.host, local)?.sample.seq).toBe(102);
  expect(request.mock.calls.map(([, options]) => Boolean(options?.headers))).toEqual([false, true, false, true]);
});

it("drops the current signed sample on a missing reply and signals when a fresh one arrives", async () => {
  let clock = 0;
  const work = pc("work", { loadKey: "key" });
  const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => {
    const seq = clock ? 102 : 101;
    const load = options?.headers && clock !== PC_LOAD_MS ? { session, seq, at: clock, cpu: 0, memUsed: 1, memTotal: 2 } : undefined;
    return Response.json({ ...liveHealth, sampleSeq: seq, sampleAgeMs: clock % PC_LOAD_MS, load });
  });
  const presence = createDevicePresence(request, () => clock, () => ({ proof: "signed" }));
  const revision = () => presence.barrier(work.host, local)?.revision;
  await presence.refreshLoads([work], local);
  const initial = revision();
  clock = PC_LOAD_MS;
  await presence.refreshLoads([work], local);
  expect(presence.liveLoad(work.host, local)).toBeUndefined();
  const missing = revision();
  expect(missing).not.toBe(initial);
  clock += 2_000;
  presence([work], local);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(presence.liveLoad(work.host, local)?.sample.seq).toBe(102);
  expect(revision()).not.toBe(missing);
});

it("withholds the current signed sample when a delayed response crosses expiry", async () => {
  let clock = 0;
  const work = pc("work", { loadKey: "key" });
  const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => {
    if (options?.headers) clock += 600;
    return Response.json({ ...liveHealth, sampleAgeMs: PC_LOAD_STALE_MS - 500,
      load: { session, seq: 101, at: Date.now(), cpu: 30, memUsed: 1, memTotal: 2 } });
  });
  const presence = createDevicePresence(request, () => clock, () => ({ proof: "signed" }));
  await presence.refreshLoads([work], local);
  expect(presence.liveLoad(work.host, local)).toBeUndefined();
  expect(presence.barrier(work.host, local)).toBeUndefined();
});

it("counts sync lag and never renews a repeated sequence on receipt", async () => {
  let clock = 0;
  const work = pc("work");
  const request = vi.fn(async () => Response.json(liveHealth));
  const presence = createDevicePresence(request, () => clock);
  const sample = { session, seq: 96, at: Date.now(), cpu: 2, memUsed: 1, memTotal: 2 };
  await presence.refreshLoads([work], local);
  expect(presence.barrier(work.host, local, sample)?.ttlMs).toBe(PC_LOAD_MS - liveHealth.sampleAgeMs);
  clock = PC_LOAD_MS;
  await presence.refreshLoads([work], local);
  expect(presence.allowsLoad(work.host, local, sample)).toBe(false);
  clock = PC_LOAD_STALE_MS;
  await presence.refreshLoads([work], local);
  expect(presence.barrier(work.host, local)).toBeUndefined();
});

it("does not repeat an unsigned request when this PC cannot sign", async () => {
  const request = vi.fn(async () => Response.json(liveHealth));
  const presence = createDevicePresence(request, undefined, () => undefined);
  const work = pc("work", { loadKey: "peer" });
  const [row] = await presence.refreshLoads([work], local);
  expect(row).toMatchObject({ offline: false, checking: false });
  expect(request).toHaveBeenCalledTimes(1);
  expect(presence.liveLoad(work.host, local)).toBeUndefined();
});

it("does not send proof to an older peer and waits for a post-reconnect sample", async () => {
  let clock = 0;
  const older = pc("old", { loadKey: "old" });
  const work = pc("work", { loadKey: "key" });
  const request = vi.fn(async (...[url, options]: Parameters<typeof fetch>) => {
    if (String(url).includes(older.host)) return Response.json({ app: "openmausbot" });
    if (clock === PC_LOAD_MS) return Response.json({}, { status: 503 });
    const seq = clock < PC_LOAD_MS ? 101 : clock < 2 * PC_LOAD_MS ? 102 : 103;
    const sampleAgeMs = seq === 102 ? 10_000 : 0;
    const load = options?.headers ? { session, seq, at: clock - sampleAgeMs, cpu: 17, memUsed: 1, memTotal: 2 } : undefined;
    return Response.json({ ...liveHealth, sampleSeq: seq, sampleAgeMs, load });
  });
  const presence = createDevicePresence(request, () => clock, () => ({ proof: "signed" }));
  const snapshot = async (at: number) => {
    clock = at;
    await presence.refreshLoads([older, work], local);
    return presence.liveLoad(work.host, local)?.sample.seq;
  };
  expect(await snapshot(0)).toBe(101);
  expect(await snapshot(PC_LOAD_MS)).toBeUndefined();
  expect(await snapshot(PC_LOAD_MS + 2_000)).toBeUndefined();
  expect(await snapshot(2 * PC_LOAD_MS)).toBe(103);
  expect(request.mock.calls.filter(([url]) => String(url).includes(older.host)).every(([, options]) => !options?.headers)).toBe(true);
});

function hangingProbe() {
  const request = vi.fn((_url, init) => new Promise<Response>((_done, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("offline")));
  }));
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  return { request, timeout };
}

it("shares one health timeout across the plain check and signed load request", async () => {
  vi.useFakeTimers();
  const { request, timeout } = hangingProbe();
  try {
    request.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve(Response.json(liveHealth)), 1_000);
    }));
    const headers = { "x-wink-pc-load": "proof" };
    const presence = createDevicePresence(request, undefined, () => headers);
    const work = pc("work", { loadKey: "key" });
    const settled = vi.fn();
    const refresh = presence.refreshLoads([work], local).then(settled);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(request.mock.calls.map(([, init]) => init.headers)).toEqual([undefined, headers]);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await refresh;
    expect(settled).toHaveBeenCalledWith([expect.objectContaining({ checking: false, offline: false, unreachable: true })]);
    expect(presence.liveLoad(work.host, local)).toBeUndefined();
    expect(timeout).toHaveBeenCalledExactlyOnceWith(1_500);
  } finally {
    timeout.mockRestore();
  }
});

it("answers on the first read once the local tailnet name has landed", async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ app: "openmausbot" }));
  const now = vi.fn(() => 0);
  const presence = createDevicePresence(request, now);
  const items = [pc("home", { current: true }), pc("work", { checking: true })];
  presence.probe(items, local);
  await vi.waitFor(() => expect(now).toHaveBeenCalledTimes(2));
  expect(presence(items, local)[1]).toMatchObject({ checking: false, offline: false });
  expect(request).toHaveBeenCalledTimes(1);
});

it("keeps a PC with a fresh record out of Offline when its probe times out", async () => {
  vi.useFakeTimers();
  const { request, timeout } = hangingProbe();
  try {
    const presence = createDevicePresence(request);
    const items = [pc("work")];
    presence(items, local);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(presence(items, local)[0]).toMatchObject({ checking: true, offline: false });
  } finally {
    timeout.mockRestore();
  }
});

it("settles a timed out probe for a stale PC in 1500 ms", async () => {
  vi.useFakeTimers();
  const { request, timeout } = hangingProbe();
  try {
    const presence = createDevicePresence(request);
    const items = [pc("work", { offline: true })];
    expect(presence(items, local)[0].checking).toBe(true);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(presence(items, local)[0].checking).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(presence(items, local)[0]).toMatchObject({ checking: false, offline: true });
  } finally {
    timeout.mockRestore();
  }
});
