import { afterEach, expect, it, vi } from "vitest";
import type { DeviceListItem } from "./device-sync.ts";
import { createDevicePresence } from "./device-presence.ts";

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

it.each([Response.json({ app: "other" }), Response.json(null), new Response("not json")])("rejects a non-Wink health answer", async (response) => {
  const presence = createDevicePresence(vi.fn().mockResolvedValue(response));
  const items = [pc("work")];
  presence(items, local);
  await vi.waitFor(() => expect(presence(items, local)[0].offline).toBe(true));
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
