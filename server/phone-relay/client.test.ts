import type { TLSSocket } from "node:tls";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BACKOFF_CAP_MS,
  BACKOFF_LONG_CAP_MS,
  DRAIN_MAX_MS,
  DRAIN_MIN_MS,
  HEARTBEAT_MS,
  RelayClient,
  TICK_MS,
  type RelayClientOptions,
  type RelayConnector,
} from "./client.ts";
import type { GuestLinkName } from "../../shared/relay-protocol.ts";
import { announceGuestLinks } from "./announce-guest-links.ts";
import { FakeClock } from "./testing/fake-clock.ts";
import { rig, type Rig } from "./testing/harness.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(cause: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (cause: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("relay client", () => {
  let r: Rig | null = null;
  let client: RelayClient | null = null;

  afterEach(async () => {
    client?.stop();
    client = null;
    await r?.close();
    r = null;
  });

  function start(options: { connector?: RelayConnector; clock?: FakeClock; random?: () => number; onGo?: (socket: TLSSocket, head: Buffer, peer: string) => void; onPoked?: () => void; links?: () => GuestLinkName[] } = {}) {
    if (!r) throw new Error("rig first");
    const clock = options.clock ?? new FakeClock();
    let changes = 0;
    const tickets: string[] = [];
    const rr = r;
    const clientOptions: RelayClientOptions = {
      relayHost: rr.relay.relayHost,
      identity: rr.identity,
      ticket: rr.relay.ticketFor(rr.identity.pk),
      connector: options.connector ?? rr.relay.connector(),
      clock,
      random: options.random ?? (() => 0.5),
      onGo: (socket, head, peer) => {
        (options.onGo ?? ((s: TLSSocket) => s.destroy()))(socket, head, peer);
        bus.emit("event");
      },
      onTicket: (ticket) => {
        tickets.push(ticket);
        return true;
      },
      onChange: () => {
        changes++;
        bus.emit("event");
      },
    };
    const onPoked = options.onPoked;
    if (onPoked) clientOptions.onPoked = () => {
      onPoked();
      bus.emit("event");
    };
    if (options.links) clientOptions.links = options.links;
    const c = new RelayClient(clientOptions);
    client = c;
    c.start();
    return { c, clock, tickets, changes: () => changes };
  }

  it("authenticates and keeps three idle data channels, refilling after go", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    const gone: string[] = [];
    const { c } = start({ onGo: (socket, _head, peer) => {
      gone.push(peer);
      socket.destroy();
    } });
    await waitFor(() => relay.idleCount(label) === 3);
    expect(c.snapshot()).toMatchObject({ state: "connected", poolIdle: 3, lastError: null });
    expect(r.relay.lookups).toBe(4);

    const phone = r.relay.phone(r.host);
    phone.on("error", () => {});
    await waitFor(() => gone.length === 1);
    expect(gone).toEqual(["203.0.113.7"]);
    await waitFor(() => relay.idleCount(label) === 3);
    expect(r.relay.lookups).toBe(5);
    phone.destroy();
  });

  it("sends a snag only after a ready that offered snags, one at a time", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const snag = (id: string) => ({ id: id.repeat(32), at: 1, event: "stalled" as const, build: "1", os: "win32", teacher: "", worker: "", pane8: "", label: "", minutes: 0, notes: [], detail: "", tail: "" });
    const old = start();
    await waitFor(() => old.c.snapshot().state === "connected");
    expect(old.c.snapshot().snags).toBe(false);
    expect(await old.c.sendSnag(snag("a"))).toBe(false);
    expect(relay.count("snag")).toBe(0);
    old.c.stop();

    relay.offerSnags = true;
    const fresh = start();
    await waitFor(() => fresh.c.snapshot().snags);
    const first = fresh.c.sendSnag(snag("b"));
    expect(await fresh.c.sendSnag(snag("c"))).toBe(false);
    expect(await first).toBe(true);
    expect(relay.snags).toEqual([snag("b")]);
    expect(fresh.c.snapshot().state).toBe("connected");
  });

  it("sends active only after a ready that offered it", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const old = start();
    await waitFor(() => old.c.snapshot().state === "connected");
    old.c.sendActive();
    old.c.stop();
    await waitFor(() => relay.count("control:close") === 1);
    expect(relay.count("active")).toBe(0);

    relay.offerActive = true;
    const fresh = start();
    await waitFor(() => fresh.c.snapshot().state === "connected");
    fresh.c.sendActive();
    await waitFor(() => relay.count("active") === 1);
    expect(fresh.c.snapshot().state).toBe("connected");
  });

  it("asks for pokes in auth only when it takes poked", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const old = start();
    await waitFor(() => old.c.snapshot().state === "connected");
    old.c.stop();
    start({ onPoked: () => {} });
    await waitFor(() => relay.count("control:ready") === 2);
    expect(relay.auths.map((auth) => auth.pokes)).toEqual([undefined, true]);
  });

  it("sends a bare poke only after a ready that offered pokes", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const old = start({ onPoked: () => {} });
    await waitFor(() => old.c.snapshot().state === "connected");
    old.c.poke();
    old.c.stop();
    await waitFor(() => relay.count("control:close") === 1);
    expect(relay.count("poke")).toBe(0);

    relay.offerPokes = true;
    const fresh = start({ onPoked: () => {} });
    fresh.c.poke();
    await waitFor(() => fresh.c.snapshot().state === "connected");
    fresh.c.poke();
    await waitFor(() => relay.count("poke") === 1);
    expect(relay.pokes).toEqual([{ type: "poke" }]);
    expect(fresh.c.snapshot().state).toBe("connected");
  });

  it("hands each poked frame to onPoked and stays connected", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    relay.offerPokes = true;
    let poked = 0;
    const { c } = start({ onPoked: () => void poked++ });
    await waitFor(() => c.snapshot().state === "connected");
    for (let i = 0; i < 3; i++) relay.send(label, { type: "poked" });
    await waitFor(() => poked === 3);
    expect(c.snapshot()).toMatchObject({ state: "connected", lastError: null });
    expect(relay.count("control:open")).toBe(1);
  });

  it("tells the relay its guest links after every ready, and hears which lead here", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    relay.offerLinks = true;
    const cafe = { name: "harbor-cafe", tag: "k7" };
    const menu = { name: "menu", tag: "m2" };
    let open = [cafe];
    const { c, clock } = start({ links: () => open });
    expect(c.takesLinks()).toBe(false);
    await waitFor(() => relay.links.length === 1 && c.takesLinks());
    expect(relay.auths[0]!.shortLinks).toBe(true);
    relay.leads = (links) => links.filter(({ name }) => name !== "menu");
    open = [cafe, menu];
    expect(await c.announceLinks()).toEqual([cafe]);
    expect([c.linkLeads(cafe), c.linkLeads(menu)]).toEqual([true, false]);
    relay.dropControl(r.identity.label);
    await waitFor(() => c.snapshot().state !== "connected");
    expect(await c.announceLinks()).toBeNull();
    clock.advance(BACKOFF_CAP_MS);
    await waitFor(() => relay.links.length === 3);
    expect(relay.links.at(-1)).toEqual([cafe, menu]);
  });

  it("reports a failed guest link announcement once and still sends the next one", async () => {
    const cause = new Error("connection closed");
    const relay = { announceLinks: vi.fn().mockRejectedValue(cause) };
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await announceGuestLinks(relay);
      await announceGuestLinks(relay);
      expect(relay.announceLinks).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenCalledExactlyOnceWith("tell the relay which guest links are open failed:", cause);
    } finally {
      report.mockRestore();
    }
  });

  it.each([["did not offer them", false], ["offers them the way 1.0.361 reads it", true]])("sends no guest links to a relay that %s", async (_which, older) => {
    r = await rig();
    const relay = r.relay;
    relay.offerOldLinks = older;
    relay.on("event", () => bus.emit("event"));
    const cafe = { name: "harbor-cafe", tag: "k7" };
    const { c } = start({ links: () => [cafe] });
    await waitFor(() => c.snapshot().state === "connected");
    expect([c.takesLinks(), await c.announceLinks(), c.linkLeads(cafe)]).toEqual([false, null, false]);
    expect(relay.count("links")).toBe(0);
    expect(c.snapshot().state).toBe("connected");
  });

  it("holds activity from before ready and sends it once the relay offers active", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    relay.offerActive = true;
    const { c } = start();
    c.sendActive();
    expect(c.snapshot().state).not.toBe("connected");
    await waitFor(() => relay.count("active") === 1);
    expect(c.snapshot().state).toBe("connected");
  });

  it("advertises reporting only from an authenticated current session", async () => {
    r = await rig();
    r.relay.reportOwner = "a".repeat(64);
    r.relay.on("event", () => bus.emit("event"));
    const { c } = start();
    expect(c.snapshot().reportOwner).toBeUndefined();
    await waitFor(() => c.snapshot().state === "connected");
    expect(c.snapshot().reportOwner).toBe("a".repeat(64));
    c.stop();
    expect(c.snapshot().reportOwner).toBeUndefined();
  });

  it("bursts toward pool.max when a phone drains the pool, bounded by parallel opens", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    r.relay.pool = { min: 1, max: 5 };
    start();
    await waitFor(() => relay.idleCount(label) === 1);
    const phone = r.relay.phone(r.host);
    phone.on("error", () => {});
    await waitFor(() => relay.idleCount(label) === 5);
    expect(r.relay.count("data:join")).toBe(6);
    phone.destroy();
  });

  it("asks for more channels on want even with idle ones left", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    r.relay.pool = { min: 1, max: 3 };
    start();
    await waitFor(() => relay.idleCount(label) === 1);
    r.relay.send(label, { type: "want", n: 2 });
    await waitFor(() => relay.idleCount(label) === 3);
  });

  it("reconnects with jittered backoff after a disconnect and resolves DNS again", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const used: string[] = [];
    const connector = r.relay.connector(() => addresses[Math.min(relay.count("control:open"), 1)], (address, alpn) => {
      if (alpn === "wink-ctl/1") used.push(address);
    });
    const { c, clock } = start({ connector, random: () => 0.5 });
    await waitFor(() => relay.idleCount(label) === 3);
    const lookupsBefore = r.relay.lookups;

    r.relay.dropControl(label);
    await waitFor(() => c.snapshot().state === "backoff" || relay.count("control:close") > 0);
    await waitFor(() => c.snapshot().state === "backoff");
    const snap = c.snapshot();
    expect(snap.lastError).toBe("connection to relay closed");
    expect(snap.nextRetryAt).toBe(clock.now() + 500);
    expect(snap.poolIdle).toBe(0);

    clock.advance(500);
    await waitFor(() => relay.idleCount(label) === 3 && c.snapshot().state === "connected");
    expect(used).toEqual(["10.0.0.1", "10.0.0.2"]);
    expect(r.relay.lookups).toBe(lookupsBefore + 4);
  });

  it.each(["offline", "unreachable", "refused"])("backs off after an hour while %s", async (cause) => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const failing: RelayConnector = {
      lookup: async () => {
        if (cause === "offline") throw new Error("ENOTFOUND");
        return "192.0.2.1";
      },
      connect: () => {
        const socket = new EventEmitter();
        queueMicrotask(() => {
          socket.emit("error", Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }));
          socket.emit("close");
        });
        return Object.assign(socket, { destroy() {} }) as unknown as TLSSocket;
      },
    };
    const clock = new FakeClock();
    relay.authMode = "close";
    const connector = cause === "refused" ? relay.connector() : failing;
    const { c } = start({ connector, clock, random: () => 0.999999 });
    const delays: number[] = [];
    for (let i = 0; i < 12; i++) {
      await waitFor(() => c.snapshot().state === "backoff");
      const next = c.snapshot().nextRetryAt ?? 0;
      delays.push(Math.round((next - clock.now()) / 1000));
      expect(c.snapshot().lastError).toContain(cause === "offline" ? "cannot resolve" : cause);
      clock.advance(next - clock.now());
    }
    expect(delays.slice(0, 6)).toEqual([1, 2, 4, 8, 16, 32]);
    expect(delays[6]).toBeLessThanOrEqual(60);
    clock.advance(60 * 60_000 - 1);
    await waitFor(() => c.snapshot().state === "backoff" && (c.snapshot().nextRetryAt ?? 0) > clock.now());
    clock.advance((c.snapshot().nextRetryAt ?? 0) - clock.now());
    await waitFor(() => c.snapshot().state === "backoff" && (c.snapshot().nextRetryAt ?? 0) > clock.now());
    if (cause !== "refused") {
      Object.assign(connector, relay.connector());
      relay.authMode = "accept";
      clock.advance(Math.min(BACKOFF_CAP_MS, (c.snapshot().nextRetryAt ?? 0) - clock.now()));
      expect(c.snapshot().state).toBe("connecting");
      await waitFor(() => c.snapshot().state === "connected");
      return;
    }
    expect((c.snapshot().nextRetryAt ?? 0) - clock.now()).toBeGreaterThan(BACKOFF_CAP_MS);
    expect((c.snapshot().nextRetryAt ?? 0) - clock.now()).toBeLessThanOrEqual(BACKOFF_LONG_CAP_MS);
  });

  it("treats a close after auth as a refused ticket and a revoke notice as final", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    r.relay.authMode = "close";
    const clock = new FakeClock();
    const { c } = start({ clock });
    await waitFor(() => c.snapshot().state === "backoff");
    expect(c.snapshot().lastError).toBe("relay refused authentication");

    r.relay.authMode = "revoke";
    clock.advance((c.snapshot().nextRetryAt ?? 0) - clock.now());
    await waitFor(() => c.snapshot().state === "rejected");
    expect(c.snapshot().lastError).toMatch(/^revoked/);
    const lookups = r.relay.lookups;
    clock.advance(24 * 60 * 60_000);
    expect(r.relay.lookups).toBe(lookups);
    expect(c.snapshot().state).toBe("rejected");
  });

  it("stops for good when superseded by another computer", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    const { c } = start();
    await waitFor(() => relay.idleCount(label) === 3);
    r.relay.send(label, { type: "notice", code: "superseded" });
    await waitFor(() => c.snapshot().state === "rejected");
    expect(c.snapshot().lastError).toMatch(/^superseded/);
  });

  it("reconnects quickly after a draining notice", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    const { c, clock } = start({ random: () => 0 });
    await waitFor(() => c.snapshot().state === "connected");
    r.relay.send(label, { type: "notice", code: "draining" });
    await waitFor(() => c.snapshot().state === "backoff");
    const wait = (c.snapshot().nextRetryAt ?? 0) - clock.now();
    expect(wait).toBeGreaterThanOrEqual(DRAIN_MIN_MS);
    expect(wait).toBeLessThanOrEqual(DRAIN_MAX_MS);
    clock.advance(wait);
    await waitFor(() => relay.count("control:ready") === 2);
  });

  it("pings, measures RTT and gives up on a silent relay", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const { c, clock } = start();
    await waitFor(() => c.snapshot().state === "connected");
    clock.advance(HEARTBEAT_MS);
    await waitFor(() => relay.count("ping") === 1);
    await waitFor(() => c.snapshot().rttMs !== null);
    expect(c.snapshot().rttMs).toBe(0);

    r.relay.answerPings = false;
    clock.advance(HEARTBEAT_MS);
    await waitFor(() => relay.count("ping") === 2);
    clock.advance(HEARTBEAT_MS);
    await waitFor(() => relay.count("ping") === 3);
    clock.advance(HEARTBEAT_MS);
    await waitFor(() => c.snapshot().state === "backoff");
    expect(c.snapshot().lastError).toBe("relay stopped answering heartbeats");
  });

  it("reconnects at once after a sleep gap instead of waiting out backoff", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const { c, clock } = start();
    await waitFor(() => c.snapshot().state === "connected");
    clock.jump(5 * 60_000);
    clock.advance(TICK_MS);
    await waitFor(() => relay.count("control:ready") === 2);
    expect(r.relay.count("control:open")).toBe(2);
  });

  it("ignores a late DNS answer from a replaced attempt", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const answers: Array<Deferred<string>> = [];
    const connects: string[] = [];
    const base = r.relay.connector();
    const connector: RelayConnector = {
      lookup: () => {
        const d = deferred<string>();
        answers.push(d);
        return d.promise;
      },
      connect: (address, servername, alpn) => {
        connects.push(`${alpn}@${address}`);
        return base.connect(address, servername, alpn);
      },
    };
    const { c, clock } = start({ connector });
    expect(answers).toHaveLength(1);
    clock.jump(5 * 60_000);
    clock.advance(TICK_MS);
    expect(answers).toHaveLength(2);
    answers[1].resolve("10.9.9.2");
    await waitFor(() => c.snapshot().state === "connected");
    answers[0].resolve("10.9.9.1");
    await Promise.resolve();
    expect(connects).toEqual(["wink-ctl/1@10.9.9.2"]);
    expect(c.snapshot().state).toBe("connected");

    // stop() while data channel lookups are pending: they never connect.
    await waitFor(() => answers.length === 5);
    c.stop();
    for (const answer of answers.slice(2)) answer.resolve("10.9.9.3");
    await Promise.resolve();
    await Promise.resolve();
    expect(connects).toEqual(["wink-ctl/1@10.9.9.2"]);
    expect(clock.pending).toBe(0);
  });

  it("stop() is idempotent, closes everything and silences callbacks", async () => {
    r = await rig();
    const relay = r.relay;
    const label = r.identity.label;
    relay.on("event", () => bus.emit("event"));
    const { c, clock, changes } = start();
    await waitFor(() => relay.idleCount(label) === 3);
    c.stop();
    const after = changes();
    c.stop();
    await waitFor(() => !relay.hasControl(label) && relay.idleCount(label) === 0);
    clock.advance(24 * 60 * 60_000);
    expect(changes()).toBe(after);
    expect(c.snapshot().state).toBe("stopped");
    expect(clock.pending).toBe(0);
  });

  it("stores a refreshed ticket from ready and uses it next time", async () => {
    r = await rig();
    const relay = r.relay;
    relay.on("event", () => bus.emit("event"));
    const fresh = r.relay.ticketFor(r.identity.pk, 2 * 365 * 24 * 3600);
    r.relay.refreshTicket = fresh;
    const { tickets } = start();
    await waitFor(() => relay.count("control:ready") === 1);
    await waitFor(() => tickets.length === 1);
    expect(tickets).toEqual([fresh]);
  });
});

/** Client changes, go callbacks and relay events all land here. */
const bus = new EventEmitter();
bus.setMaxListeners(100);

/** Resolves once `check` holds, re-checking on every client or relay event. */
function waitFor(check: () => boolean): Promise<void> {
  if (check()) return Promise.resolve();
  return new Promise((resolve) => {
    const listener = () => {
      if (!check()) return;
      bus.off("event", listener);
      resolve();
    };
    bus.on("event", listener);
  });
}
