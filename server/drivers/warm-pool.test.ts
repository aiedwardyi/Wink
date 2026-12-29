import { describe, expect, it, vi } from "vitest";

import { ram, scarce } from "../testing/ram.ts";
import { createWarmPool, type Lease, type WarmChild, type WarmPoolOptions, type WarmSession } from "./warm-pool.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const captured = { generation: 0, incarnation: "grok-1", identity: "auth-hash" };
const key = (threadId: string, engine = "grokAgent") => ({ engine, instanceId: engine, threadId });

describe("memory for ready engines", () => {
  it("a Mac with reclaimable file cache can start an engine in the background", () => {
    const f = fixture(ram("darwin", "cached"));
    expect(f.pool.idleWarmAllowed("grokAgent")).toBe(true);
    expect(f.reserve("review")).toMatchObject({ key: key("review") });
  });

  it("a ready Mac engine is still available after a minute with little free memory but plenty of file cache", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const f = fixture(ram("darwin", "cached"));
      // A handshake can start below the background limit, so admission cannot hide an eviction.
      const lease = f.reserve("review", "grokAgent", "handshake");
      ready(lease, child({ kind: "fresh" }, GiB));
      f.pass(60_000);
      expect(f.pool.take(key("review"), "fp", captured, undefined)).toHaveProperty("hit", lease);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a full Mac and low-memory Windows and Linux PCs still decline background engines", () => {
    for (const [platform, state] of scarce) {
      const f = fixture(ram(platform, state));
      expect(f.pool.idleWarmAllowed("grokAgent"), platform).toBe(false);
      expect(f.reserve("review"), platform).toBe("denied");
    }
  });
});

function fixture(options: Partial<WarmPoolOptions> = {}) {
  let now = 1_000_000;
  let tick: (() => void) | undefined;
  const mem = { total: 32 * GiB, free: 16 * GiB, cpus: 16 };
  const net = { addresses: "192.168.0.7" };
  const pool = createWarmPool({
    now: () => now,
    network: () => net.addresses,
    timers: { setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = undefined; } },
    totalmem: () => mem.total,
    freemem: () => mem.free,
    cpus: () => mem.cpus,
    ...options,
  });
  return {
    pool,
    mem,
    net,
    skip(ms: number) { now += ms; },
    pass(ms: number) {
      for (let spent = 0; spent < ms; spent += 60_000) {
        now += 60_000;
        tick?.();
      }
    },
    reserve(threadId: string, engine?: string, kind: "speculative" | "handshake" | "kept" = "speculative") {
      return pool.reserve(key(threadId, engine), "fp", captured, kind);
    },
  };
}

function child(session: WarmSession = { kind: "fresh" }, rss?: number) {
  let alive = true;
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => { exit = resolve; });
  let held = false;
  const handle = {
    session,
    alive: () => alive,
    close: vi.fn(async (_reason: string) => {
      alive = false;
      if (held) await exited;
    }),
    ...(rss === undefined ? {} : { rssProbe: () => rss }),
    holdExit() { held = true; },
    exit,
  };
  return handle satisfies WarmChild;
}

function ready(lease: Lease | "busy" | "denied", made = child()) {
  if (typeof lease === "string") throw new Error(`expected a lease, got ${lease}`);
  lease.attach(made);
  lease.ready();
  return { lease, child: made };
}

const asLease = (lease: Lease | "busy" | "denied") => {
  if (typeof lease === "string") throw new Error(`expected a lease, got ${lease}`);
  return lease;
};

describe("warm pool", () => {
  it("concurrent reserves take the cap before spawning", () => {
    const { reserve } = fixture();
    const first = [reserve("t1"), reserve("t2"), reserve("t3")];
    expect(first.map((lease) => typeof lease)).toEqual(["object", "object", "string"]);
    expect(first[2]).toBe("denied");
    expect(reserve("t4", "museAgent")).not.toBe("denied");
    expect(reserve("t5", "museAgent")).toBe("denied");
    expect(reserve("t6", "antigravityAgent")).toBe("denied");
  });

  it("busy take cannot fall through to another spawn", () => {
    const { pool, reserve } = fixture();
    const { lease } = ready(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("busy");
    expect(reserve("t1")).toBe("busy");
  });

  it("invalidating a never-ready prepare closes its existing child", () => {
    const { pool, reserve } = fixture();
    const lease = asLease(reserve("t1"));
    const made = child();
    lease.attach(made);
    pool.invalidate({ engine: "grokAgent" }, "sign-out");
    expect(lease.signal.aborted).toBe(true);
    expect(made.close).toHaveBeenCalledTimes(1);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("miss");
  });

  it("Stop cancels adoption before readiness", async () => {
    const { pool, reserve } = fixture();
    const lease = asLease(reserve("t1"));
    const made = child();
    lease.attach(made);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ pending: lease });
    lease.release("stop");
    lease.ready();
    expect(lease.signal.aborted).toBe(true);
    expect(pool.offer(lease)).toBe(false);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("miss");
    expect(made.close).toHaveBeenCalledTimes(1);
    await pool.closeAll("test");
    expect(pool.stats().reserved).toBe(0);
  });

  it("old callbacks cannot release a replacement lease", () => {
    const { pool, reserve } = fixture();
    const old = asLease(reserve("t1"));
    old.release("failed");
    const next = asLease(reserve("t1"));
    expect(next).not.toBe(old);
    const late = child();
    old.release("late");
    old.attach(late);
    old.ready();
    expect(pool.offer(old)).toBe(false);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(next.signal.aborted).toBe(false);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ pending: next });
  });

  it("failed setup releases exactly once", async () => {
    const { pool, reserve } = fixture();
    const lease = asLease(reserve("t1"));
    const made = child();
    lease.attach(made);
    lease.release("spawn failed");
    lease.release("spawn failed");
    expect(made.close).toHaveBeenCalledTimes(1);
    await pool.closeAll("test");
    expect(pool.stats().reserved).toBe(0);
    expect([reserve("t2"), reserve("t3", "museAgent"), reserve("t4", "museAgent")]).not.toContain("denied");
  });

  it("old instance disposal preserves replacement reservations", () => {
    const { pool } = fixture();
    const old = asLease(pool.reserve(key("t1"), "fp", { ...captured, incarnation: "grok-1" }, "speculative"));
    const next = asLease(pool.reserve(key("t2"), "fp", { ...captured, incarnation: "grok-2" }, "speculative"));
    pool.invalidate({ instanceId: "grokAgent", incarnation: "grok-1" }, "dispose");
    expect(old.signal.aborted).toBe(true);
    expect(next.signal.aborted).toBe(false);
    expect(pool.take(key("t2"), "fp", { ...captured, incarnation: "grok-2" }, undefined)).toEqual({ pending: next });
  });

  it("pending, idle, closing and handshake children all count", async () => {
    const { pool, reserve } = fixture();
    asLease(reserve("pending", "grokAgent"));
    ready(reserve("idle", "museAgent"));
    const closing = asLease(reserve("closing", "antigravityAgent"));
    const slow = child();
    slow.holdExit();
    closing.attach(slow);
    closing.release("done");
    const handshake = asLease(reserve("handshake", "museAgent", "handshake"));
    expect(pool.stats()).toMatchObject({ reserved: 4, pending: 2, idle: 1, closing: 1 });
    expect(reserve("next", "antigravityAgent")).toBe("denied");
    slow.exit();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pool.stats().closing).toBe(0);
    expect(reserve("next", "antigravityAgent")).toBe("denied");
    handshake.release("done");
    expect(reserve("next", "antigravityAgent")).not.toBe("denied");
  });

  it("many tabs share one lease", () => {
    const { pool, reserve } = fixture();
    const tabs = [reserve("t1"), reserve("t1"), reserve("t1")];
    expect(new Set(tabs).size).toBe(1);
    expect(pool.stats().reserved).toBe(1);
  });

  it("an evicting reserve on a full engine frees its least recently used idle slot, never one in use", () => {
    const { pool, skip, mem } = fixture();
    const evicting = (threadId: string) => {
      pool.open(key(threadId, "antigravityAgent"));
      return pool.reserve(key(threadId, "antigravityAgent"), "fp", captured, "speculative", { evict: true });
    };
    const oldest = ready(evicting("t1"));
    skip(1_000);
    const used = ready(evicting("t2"));
    expect(pool.take(key("t2", "antigravityAgent"), "fp", captured, undefined)).toEqual({ hit: used.lease });
    skip(1_000);
    const older = ready(evicting("t3"));
    skip(1_000);
    const newer = ready(evicting("t4"));
    expect(pool.reserve(key("t5", "antigravityAgent"), "fp", captured, "speculative")).toBe("denied");
    expect(oldest.child.close).toHaveBeenCalledOnce();
    expect(older.child.close).not.toHaveBeenCalled();
    ready(evicting("t5"));
    expect(older.child.close).toHaveBeenCalledOnce();
    expect([used.child, newer.child].map((made) => made.close.mock.calls.length)).toEqual([0, 0]);
    // a small PC mid-turn frees nothing it could not use
    mem.total = 4 * GiB;
    expect(evicting("t6")).toBe("denied");
    expect(newer.child.close).not.toHaveBeenCalled();
  });

  it("an evicting reserve frees only idle slots of chats opened before its own", () => {
    const { pool } = fixture();
    const gemini = (threadId: string) => key(threadId, "antigravityAgent");
    const evicting = (threadId: string) => pool.reserve(gemini(threadId), "fp", captured, "speculative", { evict: true });
    pool.open(gemini("a"));
    pool.open(gemini("b"));
    const b = ready(evicting("b"));
    pool.open(gemini("c"));
    const c = ready(evicting("c"));
    pool.open(gemini("b"));
    // a background turn ending: its chat was opened before both
    expect(evicting("a")).toBe("denied");
    expect(evicting("never-opened")).toBe("denied");
    expect([b, c].map((made) => made.child.close.mock.calls.length)).toEqual([0, 0]);
    pool.open(gemini("d"));
    ready(evicting("d"));
    expect(c.child.close).toHaveBeenCalledOnce();
    expect(b.child.close).not.toHaveBeenCalled();
  });

  it("a healthy same-key child is not evicted for a repeat prepare", () => {
    const { pool, reserve } = fixture();
    const { lease, child: made } = ready(reserve("t1"));
    expect(reserve("t1")).toBe(lease);
    expect(made.close).not.toHaveBeenCalled();
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
  });

  it("smaller-PC mode keeps 1 and none during a live turn", () => {
    let live = false;
    const small = fixture({ liveTurns: () => live });
    small.mem.total = 6 * GiB;
    small.mem.free = 3 * GiB;
    const only = asLease(small.reserve("t1"));
    expect(small.reserve("t2", "museAgent")).toBe("denied");
    only.release("done");
    live = true;
    expect(small.reserve("t2", "museAgent")).toBe("denied");
    live = false;
    const { child: made } = ready(small.reserve("t2", "museAgent"));
    live = true;
    small.pass(60_000);
    expect(made.close).toHaveBeenCalledTimes(1);

    const fewCores = fixture();
    fewCores.mem.cpus = 4;
    const { lease } = ready(fewCores.reserve("t1"));
    expect(fewCores.pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
    expect(fewCores.reserve("t2", "museAgent")).toBe("denied");
  });

  it("memory pressure evicts the largest child", () => {
    const { pool, mem, reserve, pass } = fixture();
    const small = ready(reserve("t1"), child({ kind: "fresh" }, 100 * MiB));
    const large = ready(reserve("t2"), child({ kind: "fresh" }, 300 * MiB));
    const mid = ready(reserve("t3", "museAgent"), child({ kind: "fresh" }, 200 * MiB));
    expect(pool.stats().rssMiB).toBe(600);
    mem.free = 0.15 * mem.total - 250 * MiB;
    pass(60_000);
    expect(large.child.close).toHaveBeenCalledTimes(1);
    expect(mid.child.close).not.toHaveBeenCalled();
    expect(small.child.close).not.toHaveBeenCalled();
    expect(reserve("t4", "antigravityAgent")).toBe("denied");
  });

  it("a host kept after its turn ignores the warm floor, keeps the caps, and goes under 1.5 GB free", () => {
    const { pool, mem, reserve, pass } = fixture();
    mem.free = 0.15 * mem.total - 1 * GiB;
    expect(reserve("t1", "museAgent")).toBe("denied");
    const first = ready(reserve("t1", "museAgent", "kept"));
    const second = ready(reserve("t2", "museAgent", "kept"));
    expect(reserve("t3", "museAgent", "kept")).toBe("denied");
    pass(60_000);
    expect(pool.stats().idle).toBe(2);
    mem.free = 1 * GiB;
    pass(60_000);
    expect(first.child.close).toHaveBeenCalledTimes(1);
    expect(second.child.close).toHaveBeenCalledTimes(1);
  });

  it("a small PC drops a kept host while a turn runs", () => {
    let live = false;
    const small = fixture({ liveTurns: () => live });
    small.mem.total = 6 * GiB;
    small.mem.free = 3 * GiB;
    const { child: made } = ready(small.reserve("t1", "museAgent", "kept"));
    small.pass(60_000);
    expect(made.close).not.toHaveBeenCalled();
    live = true;
    small.pass(60_000);
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("yieldToWorker closes idle and cancels pending without awaiting", () => {
    const { pool, reserve } = fixture();
    const idle = ready(reserve("t1"));
    const pending = asLease(reserve("t2", "museAgent"));
    const resume = pool.yieldToWorker("worker launch");
    expect(typeof resume).toBe("function");
    expect(idle.child.close).toHaveBeenCalledTimes(1);
    expect(pending.signal.aborted).toBe(true);
    expect(reserve("t3")).toBe("denied");
    resume();
    resume();
    expect(reserve("t3")).not.toBe("denied");
    const again = pool.yieldToWorker("second launch");
    expect(reserve("t4", "museAgent")).toBe("denied");
    again();
  });

  it("a stale sweep closes idle children at take", () => {
    const { pool, reserve, skip } = fixture();
    const { child: made } = ready(reserve("t1"));
    skip(151_000);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("miss");
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("closes a kept child at the next take once the network changed", () => {
    const { pool, reserve, net } = fixture();
    const { child: made } = ready(reserve("t1"));
    net.addresses = "10.8.0.2,192.168.0.7";
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("miss");
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("opening a chat replaces a child kept from before a network change", () => {
    const { pool, reserve, net } = fixture();
    const { lease: old, child: made } = ready(reserve("t1"));
    expect(reserve("t1")).toBe(old);
    net.addresses = "10.0.0.4";
    const { lease: next } = ready(reserve("t1"));
    expect(next).not.toBe(old);
    expect(made.close).toHaveBeenCalledTimes(1);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: next });
  });

  it("a network change leaves a running turn's child alone and keeps it for the next", () => {
    const { pool, reserve, net } = fixture();
    const { lease, child: made } = ready(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
    net.addresses = "10.0.0.4";
    expect(reserve("t1")).toBe("busy");
    expect(pool.offer(lease)).toBe(true);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
    expect(made.close).not.toHaveBeenCalled();
  });

  it("closes idle children after 10 minutes", () => {
    const { reserve, pass } = fixture();
    const { child: made } = ready(reserve("t1"));
    pass(9 * 60_000);
    expect(made.close).not.toHaveBeenCalled();
    pass(60_000);
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("refuses offers after the final closeAll", async () => {
    const { pool, reserve } = fixture();
    const { lease, child: made } = ready(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
    await pool.closeAll("exit", { final: true });
    expect(pool.offer(lease)).toBe(false);
    expect(made.close).toHaveBeenCalledTimes(1);
    expect(reserve("t2")).toBe("denied");
    expect(reserve("t3", "museAgent", "handshake")).toBe("denied");
  });

  it("never closes a child in use", async () => {
    const { pool, mem, reserve, pass, skip } = fixture();
    const { lease, child: made } = ready(reserve("t1"), child({ kind: "loaded", id: "sess-1" }, 500 * MiB));
    expect(pool.take(key("t1"), "fp", captured, "sess-1")).toEqual({ hit: lease });
    pass(15 * 60_000);
    mem.free = 0;
    pass(60_000);
    skip(200_000);
    expect(pool.take(key("t1"), "fp", captured, "sess-1")).toBe("busy");
    pool.yieldToWorker("worker launch")();
    pool.barrier({ engine: "grokAgent" }, "sign-out")();
    pool.invalidate({ instanceId: "grokAgent" }, "dispose");
    await pool.closeAll("reload");
    expect(made.close).not.toHaveBeenCalled();
    expect(lease.signal.aborted).toBe(false);
    expect(pool.offer(lease)).toBe(false);
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("a barrier blocks adoption until resolved and moves the generation", () => {
    const { pool, reserve } = fixture();
    const { lease } = ready(reserve("t1"));
    const before = pool.generation(key("t1"));
    const resolve = pool.barrier({ instanceId: "grokAgent" }, "sign-in");
    expect(pool.generation(key("t1"))).toBe(before + 1);
    expect(lease.signal.aborted).toBe(true);
    expect(reserve("t1")).toBe("denied");
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("miss");
    expect(reserve("t2", "museAgent")).not.toBe("denied");
    resolve();
    const next = ready(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: next.lease });
  });

  it("a loaded child serves only its own cursor at take", () => {
    const { pool, reserve } = fixture();
    const { child: made } = ready(reserve("t1"), child({ kind: "loaded", id: "sess-1" }));
    expect(pool.take(key("t1"), "fp", captured, "sess-2")).toBe("miss");
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("closeAll stops waiting for a child whose close never settles", async () => {
    const { pool, reserve } = fixture();
    const hung = child();
    hung.holdExit();
    ready(reserve("t1"), hung);
    const result = await Promise.race([
      pool.closeAll("exit", { final: true, boundMs: 20 }).then(() => "closed"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
    ]);
    expect(result).toBe("closed");
    expect(hung.close).toHaveBeenCalledTimes(1);
  });

  it("a pending adoption releases a child made for another session", () => {
    const { pool, reserve } = fixture();
    const wrong = asLease(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, "sess-B")).toEqual({ pending: wrong });
    const other = child({ kind: "loaded", id: "sess-A" });
    wrong.attach(other);
    wrong.ready();
    expect(wrong.signal.aborted).toBe(true);
    expect(other.close).toHaveBeenCalledTimes(1);
    expect(pool.offer(wrong)).toBe(false);

    const right = asLease(reserve("t2"));
    expect(pool.take(key("t2"), "fp", captured, "sess-B")).toEqual({ pending: right });
    ready(right, child({ kind: "loaded", id: "sess-B" }));
    expect(right.signal.aborted).toBe(false);
    expect(pool.offer(right)).toBe(true);
  });

  it("a joiner's release does not abort the owner's prepare", () => {
    const { reserve } = fixture();
    const owner = asLease(reserve("t1"));
    const joiner = asLease(reserve("t1"));
    expect(joiner).toBe(owner);
    joiner.release("tab closed");
    const made = child();
    owner.attach(made);
    expect(owner.signal.aborted).toBe(false);
    expect(made.close).not.toHaveBeenCalled();
    owner.release("spawn failed");
    expect(owner.signal.aborted).toBe(true);
    expect(made.close).toHaveBeenCalledTimes(1);
  });

  it("a prepare that never becomes ready expires and frees its slot", () => {
    const small = fixture();
    small.mem.total = 6 * GiB;
    small.mem.free = 3 * GiB;
    const stuck = asLease(small.reserve("t1"));
    small.pass(60_000);
    expect(stuck.signal.aborted).toBe(false);
    small.pass(60_000);
    expect(stuck.signal.aborted).toBe(true);
    expect(small.pool.stats().reserved).toBe(0);
    expect(small.reserve("t2", "museAgent")).not.toBe("denied");
  });

  it("an adopted prepare that never becomes ready expires", () => {
    const { pool, reserve, pass } = fixture();
    const stuck = asLease(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ pending: stuck });
    pass(60_000);
    expect(stuck.signal.aborted).toBe(false);
    pass(60_000);
    expect(stuck.signal.aborted).toBe(true);
    expect(pool.take(key("t1"), "fp", captured, undefined)).toBe("miss");
  });

  it("a same-key replace is not denied by its own closing child", () => {
    const small = fixture();
    small.mem.total = 6 * GiB;
    small.mem.free = 3 * GiB;
    const slow = child();
    slow.holdExit();
    ready(small.pool.reserve(key("t1"), "fp-old", captured, "speculative"), slow);
    expect(typeof small.pool.reserve(key("t1"), "fp-new", captured, "speculative")).toBe("object");
    expect(small.pool.stats()).toMatchObject({ pending: 1, closing: 1 });
    slow.exit();
  });

  it("a turn-end replace is not denied by its own closing child and keeps the cap", () => {
    const { pool, reserve } = fixture();
    const other = ready(reserve("t2"));
    const used = ready(reserve("t1"));
    used.child.holdExit();
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: used.lease });
    used.lease.release("used");
    expect(typeof pool.reserve(key("t1"), "fp", captured, "speculative", { evict: true })).toBe("object");
    expect(other.child.close).not.toHaveBeenCalled();
    expect(pool.stats()).toMatchObject({ pending: 1, idle: 1, closing: 1 });
    expect(reserve("t3")).toBe("denied");
    used.child.exit();
  });

  it("offer records the child's session after the turn", () => {
    const { pool, reserve } = fixture();
    const { lease, child: made } = ready(reserve("t1"));
    expect(pool.take(key("t1"), "fp", captured, undefined)).toEqual({ hit: lease });
    expect(pool.offer(lease, { kind: "loaded", id: "sess-1" })).toBe(true);
    expect(pool.take(key("t1"), "fp", captured, "sess-1")).toEqual({ hit: lease });
    expect(made.close).not.toHaveBeenCalled();
  });

  it("a child attached after its lease was released counts until it exits", async () => {
    const { pool, reserve } = fixture();
    const first = asLease(reserve("t1"));
    first.release("stop");
    const late = child();
    late.holdExit();
    first.attach(late);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(pool.stats().closing).toBe(1);
    asLease(reserve("t2"));
    expect(reserve("t3")).toBe("denied");
    late.exit();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reserve("t3")).not.toBe("denied");
  });
});
