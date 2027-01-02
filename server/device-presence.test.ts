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
  const allows = (seq: number) => presence.allowsLoad(work, local, sample(seq));
  const revision = () => presence.barrier(work, local)?.revision;
  presence([work], local);
  await vi.waitFor(() => expect(allows(100)).toBe(true));
  const initial = revision();
  clock = 2_000;
  answer = () => Response.json({ ...liveHealth, sampleSeq: 102 });
  presence([work], local);
  await vi.waitFor(() => expect(presence.barrier(work, local)?.sampleSeq).toBe(102));
  expect(allows(101)).toBe(true);
  expect(revision()).toBe(initial);
  expect(allows(96)).toBe(false);
  expect(presence.allowsLoad(work, undefined, sample(102))).toBeFalsy();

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
  expect(presence.allowsLoad(work, local, delayed)).toBe(false);
  expect(presence.allowsLoad(work, local, { ...delayed, seq: 103, at: 1_004_000 + skew })).toBe(true);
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
  const setup = { state: "checking" as const };
  expect(retainedLoadKey(undefined, key, setup)).toBeUndefined();
  expect(retainedLoadKey({ ...own, loadKey: undefined }, key, setup)).toBeUndefined();
  expect(retainedLoadKey({ ...own, relayHost: own.host }, key, setup)).toBeUndefined();
  expect(key).not.toHaveBeenCalled();
  expect(retainedLoadKey(own, key, setup)).toBe("prior");
  expect(retainedLoadKey(own, () => "rotated", setup)).toBeUndefined();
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
  expect(loadScope(undefined, { ...setup, state: "disabled" }, items)).toBe(false);
  for (const state of ["checking", "missing", "serve-disabled", "not-running"] as const) {
    expect(loadScope(undefined, { ...setup, state }, items)).toBeUndefined();
  }
  expect(loadScope(undefined, { ...setup, backendState: "Stopped" }, items)).toBeUndefined();
  expect(loadScope(undefined, setup, [work])).toBeUndefined();
  const roster = [...items, pc("undiscovered", keyed)];
  const scope = loadScope(undefined, setup, roster);
  expect(scope instanceof Set && scope.size).toBe(1);
  expect(await presence.refreshLoads(roster, scope)).toEqual([{ ...home, checking: false }, ...roster.slice(1)]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(presence.liveLoad(work, scope)).toBeUndefined();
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
    return presence.liveLoad(work, scope)?.sample.seq;
  };
  expect(await read(0, [work])).toBe(101);
  expect(await read(10_000, [])).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  expect(await read(20_000, [work])).toBeUndefined();
  expect(await read(PC_LOAD_MS, [work])).toBe(102);
});

const home = pc("home", { current: true, loadKey: "own" });
const studio = pc("studio", { machine: "1".repeat(32), loadKey: "peer" });
const recovery = { state: "error" as const, backendState: "Running", pcs: [studio] };
const signedHealth = (options?: RequestInit, seq = 101, sampleAgeMs = 0, id = session) => Response.json({
  ...liveHealth, session: id, sampleSeq: seq, sampleAgeMs,
  load: options?.headers ? { session: id, seq, at: 0, cpu: 36, memUsed: 1, memTotal: 2 } : undefined,
});

it("drops the previous key on explicit opt-out, even before the next heartbeat", () => {
  const key = vi.fn(() => home.loadKey);
  expect(retainedLoadKey(home, key, { state: "disabled" })).toBeUndefined();
  expect(key).not.toHaveBeenCalled();
  expect(retainedLoadKey(home, key, recovery)).toBe(home.loadKey);
});

it.each([
  [true, local], [false, local], [true, undefined], [false, undefined],
] as const)("binds duplicate host checks to the synced PC (eligible first %s, host %s)", async (first, host) => {
  const second = pc("other", { host: studio.host, machine: "2".repeat(32) });
  for (const other of [second, { ...second, checking: true, loadKey: "pending" }, { ...second, offline: true, loadKey: "old" }]) {
    const items = first ? [home, studio, other] : [home, other, studio];
    const scope = loadScope(host, recovery, items);
    const proof = vi.fn((item: DeviceListItem) => ({ marker: item.deviceId }));
    const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => signedHealth(options));
    const presence = createDevicePresence(request, () => 0, proof);
    await presence.refreshLoads(items, scope);
    expect(proof.mock.calls.map(([item]) => item.deviceId)).toEqual(["studio"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(presence.liveLoad(studio, scope)?.sample.cpu).toBe(36);
    expect(presence.liveLoad(other, scope)).toBeUndefined();
    expect(presence.barrier(other, scope)).toBeUndefined();
  }
});

it.each([local, undefined])("withholds ambiguous keyed rows and rejects unmatched identities (host %s)", async (host) => {
  const other = pc("other", { host: studio.host, machine: "2".repeat(32), loadKey: "second" });
  const proof = vi.fn(() => ({ marker: "signed" }));
  const presence = createDevicePresence(async (_, options) => signedHealth(options), () => 0, proof);
  for (const items of [[home, other, studio], [home, studio, other]]) {
    await presence.refreshLoads(items, loadScope(host, recovery, items));
    expect(proof).not.toHaveBeenCalled();
  }
  const scope = loadScope(host, recovery, [home, studio]);
  for (const change of [{ machine: other.machine }, { deviceId: other.deviceId }, { loadKey: other.loadKey }, { host: local }]) {
    await presence.refreshLoads([home, { ...studio, ...change }], scope);
    expect(proof).not.toHaveBeenCalled();
  }
});

it("never signs for a replaced pending PC or loses the replacement's reading", async () => {
  let finish!: (response: Response) => void;
  const proof = vi.fn((item: DeviceListItem) => ({ marker: item.deviceId }));
  const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => signedHealth(options));
  request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  const presence = createDevicePresence(request, () => 0, proof);
  const old = presence.refreshLoads([studio], local);
  const next = { ...studio, machine: "2".repeat(32), deviceId: "next" };
  const current = presence.refreshLoads([next], local);
  finish(signedHealth());
  await Promise.all([old, current]);
  expect(proof.mock.calls.map(([item]) => item.deviceId)).toEqual(["next"]);
  expect(presence.liveLoad(studio, local)).toBeUndefined();
  expect(presence.liveLoad(next, local)?.sample.cpu).toBe(36);
});

it.each([true, false])("keeps the sequence floor across discovery loss (record kept %s)", async (kept) => {
  const items = [home, studio];
  const scope = loadScope(undefined, recovery, items);
  for (const [seq, age, id, allowed] of [
    [100, 0, session, false], [101, 0, session, false], [101, 40_000, session, false],
    [102, 10_000, session, true], [1, 10_000, "fedcba9876543210", true], [1, 40_000, "fedcba9876543210", false],
  ] as const) {
    let clock = 0;
    const presence = createDevicePresence(async (_, options) => clock ? signedHealth(options, seq, age, id) : signedHealth(options),
      () => clock, () => ({ marker: "proof" }));
    await presence.refreshLoads(items, scope);
    expect(presence.liveLoad(studio, scope)?.sample.seq).toBe(101);
    clock = 10_000;
    presence(kept ? items : [home], loadScope(undefined, { ...recovery, pcs: [] }, items));
    expect(presence.liveLoad(studio, scope)).toBeUndefined();
    clock = 40_000;
    await presence.refreshLoads(items, scope);
    expect(presence.liveLoad(studio, scope)?.sample.seq).toBe(allowed ? seq : undefined);
  }
});

it("clears sequence history on explicit disable", async () => {
  const items = [home, studio];
  const scope = loadScope(undefined, recovery, items);
  let clock = 0;
  const request = vi.fn(async (...[, options]: Parameters<typeof fetch>) => signedHealth(options));
  const presence = createDevicePresence(request, () => clock, () => ({ marker: "proof" }));
  await presence.refreshLoads(items, scope);
  clock = 10_000;
  presence(items, undefined);
  presence(items, loadScope(undefined, { state: "disabled" }, items));
  clock = 20_000;
  request.mockImplementation(async (_, options) => signedHealth(options, 100, 15_000));
  await presence.refreshLoads(items, scope);
  expect(presence.liveLoad(studio, scope)?.sample.seq).toBe(100);
});

it.each(["checking", "discovery checking", "eviction"])("keeps a rejected sequence hidden after %s", async (change) => {
  let clock = 0;
  let seq = 101;
  const presence = createDevicePresence(async (_, options) => signedHealth(options, seq), () => clock, () => ({ marker: "proof" }));
  const read = async (item: DeviceListItem) => {
    const items = [home, item];
    const scope = loadScope(change === "checking" ? local : undefined, { ...recovery, pcs: [item] }, items);
    await presence.refreshLoads(items, scope);
    return presence.liveLoad(item, scope)?.sample.seq;
  };
  expect(await read(studio)).toBe(101);
  clock = 10_000;
  presence([], undefined);
  clock = 40_000;
  expect(await read(studio)).toBeUndefined();
  if (change === "eviction") {
    for (let index = 0; index < 128; index++) await read(pc("peer" + index, { loadKey: "peer" }));
  } else {
    expect(await read({ ...studio, checking: true })).toBeUndefined();
  }
  for (seq of [101, 100, 101, 102]) {
    clock += PC_LOAD_MS;
    expect(await read(studio)).toBe(seq === 102 ? 102 : undefined);
  }
  presence([], loadScope(undefined, { state: "disabled" }, []));
  seq = 100;
  expect(await read(studio)).toBe(100);
});

it("discards a pending proof when explicitly disabled", async () => {
  const items = [home, studio];
  const scope = loadScope(undefined, recovery, items);
  let finish!: (response: Response) => void;
  const proof = vi.fn(() => ({ marker: "proof" }));
  const presence = createDevicePresence(() => new Promise<Response>((resolve) => { finish = resolve; }), () => 0, proof);
  const snapshot = presence.refreshLoads(items, scope);
  presence(items, loadScope(undefined, { state: "disabled" }, items));
  finish(signedHealth());
  await snapshot;
  expect(proof).not.toHaveBeenCalled();
  expect(presence.barrier(studio, scope)).toBeUndefined();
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
  expect(presence.liveLoad(work, local)?.sample.seq).toBe(101);
  clock = PC_LOAD_MS - 500;
  presence([work], local);
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock = PC_LOAD_MS;
  const snapshot = presence.refreshLoads([work], local);
  if (pending) finish();
  await snapshot;
  expect(presence.liveLoad(work, local)?.sample.seq).toBe(102);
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
  const revision = () => presence.barrier(work, local)?.revision;
  await presence.refreshLoads([work], local);
  const initial = revision();
  clock = PC_LOAD_MS;
  await presence.refreshLoads([work], local);
  expect(presence.liveLoad(work, local)).toBeUndefined();
  const missing = revision();
  expect(missing).not.toBe(initial);
  clock += 2_000;
  presence([work], local);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(presence.liveLoad(work, local)?.sample.seq).toBe(102);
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
  expect(presence.liveLoad(work, local)).toBeUndefined();
  expect(presence.barrier(work, local)).toBeUndefined();
});

it("counts sync lag and never renews a repeated sequence on receipt", async () => {
  let clock = 0;
  const work = pc("work");
  const request = vi.fn(async () => Response.json(liveHealth));
  const presence = createDevicePresence(request, () => clock);
  const sample = { session, seq: 96, at: Date.now(), cpu: 2, memUsed: 1, memTotal: 2 };
  await presence.refreshLoads([work], local);
  expect(presence.barrier(work, local, sample)?.ttlMs).toBe(PC_LOAD_MS - liveHealth.sampleAgeMs);
  clock = PC_LOAD_MS;
  await presence.refreshLoads([work], local);
  expect(presence.allowsLoad(work, local, sample)).toBe(false);
  clock = PC_LOAD_STALE_MS;
  await presence.refreshLoads([work], local);
  expect(presence.barrier(work, local)).toBeUndefined();
});

it("does not repeat an unsigned request when this PC cannot sign", async () => {
  const request = vi.fn(async () => Response.json(liveHealth));
  const presence = createDevicePresence(request, undefined, () => undefined);
  const work = pc("work", { loadKey: "peer" });
  const [row] = await presence.refreshLoads([work], local);
  expect(row).toMatchObject({ offline: false, checking: false });
  expect(request).toHaveBeenCalledTimes(1);
  expect(presence.liveLoad(work, local)).toBeUndefined();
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
    return presence.liveLoad(work, local)?.sample.seq;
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
    expect(presence.liveLoad(work, local)).toBeUndefined();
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

it.each(["before", "during"])("drops an old refusal when a slow PC checks in %s the probe", async when => {
  vi.useFakeTimers();
  const { request, timeout } = hangingProbe();
  try {
    request.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const presence = createDevicePresence(request);
    const work = pc("work", { offline: true });
    const fresh = { ...work, offline: false, lastSeen: Date.now() };
    presence([work], local);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(presence([when === "before" ? fresh : work], local)[0].offline).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(presence([fresh], local)[0]).toMatchObject({ checking: true, offline: false, unreachable: true });
    expect(presence.answered(fresh)).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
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
