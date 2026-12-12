import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { writeFileAtomic } from "./atomic.ts";
import { alias, orderedLogins, permitted, successors, type Login, type Rotation } from "./limit-rotation.ts";
import { hasCapacity, LimitWaits } from "./limit-wait.ts";
import { LimitWaitStore, type LimitWait } from "./limit-wait-store.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) removeTestData(dir);
});

const makeSlot = (id: string, email = id + "@example.test"): Login => ({
  id, base: "base", engine: "claude", generation: id === "base" ? 0 : 1,
  identity: createHash("sha256").update(email).digest("hex"), loginKey: "key-" + id,
});
const capacity = (at: number) => ({
  observedAt: new Date(at).toISOString(),
  windows: ["five_hour", "seven_day"].map(id => ({ id, usedPercent: 10, resetsAt: null })),
});
const flush = () => new Promise<void>(done => setImmediate(done));

function fixture(ids = ["base", "next", "last"]) {
  const dir = createFixtureHome("rotation-");
  dirs.push(dir);
  const file = join(dir, "waits.json");
  const policy = (value: string) => writeFileSync(join(dir, "reserved-logins.json"), value);
  const state = { main: "base", now: 1_800_000_000_000, request: "instruction", owner: "device", fail: false, pending: false };
  const slots = ids.map(id => makeSlot(id));
  const writes: string[] = [];
  const login = (id: string) => slots.find(slot => slot.id === id);
  const verify = vi.fn(async (_slot: Login) => true);
  const commit = vi.fn(async (id: string, guard: () => boolean) => {
    if (!guard()) throw new Error("stale");
    writes.push(id);
    state.main = id;
  });
  const stored = vi.fn(() => capacity(state.now));
  const rotation: Rotation = {
    stored,
    snapshot: () => structuredClone(slots), login, verify, commit,
    allowed: slot => permitted(dir, slot), eligible: () => true,
    current: row => !state.pending && state.main === row.selection.instanceId,
    control: (_row, target) => state.request + target.id,
    label: slot => slot.id,
  };
  const dispatch = vi.fn(async (_row: LimitWait) => {});
  const released = vi.fn();
  const handoff = vi.fn(() => undefined);
  const usage = vi.fn(async (_row: LimitWait) => ({ report: capacity(state.now), retryAt: 0 }));
  const open = () => new LimitWaits({
    store: new LimitWaitStore(file, (...args) => {
      if (state.fail) throw new Error("disk full");
      writeFileAtomic(...args);
    }),
    current: botId => ({ threadId: botId + "-thread", controlKey: state.request + state.main, requestKey: state.request, busy: false }),
    now: () => state.now, deviceId: () => state.owner, usage, dispatch, rotation, released, handoff,
  });
  let waits = open();
  const hit = (previous?: LimitWait, bot = "bot", model = false, pinned = false) => {
    const thread = bot + "-thread";
    const slot = login(state.main)!;
    const selection = { instanceId: slot.id, mode: pinned ? "pinned" as const : "automatic" as const, model: "opus", effort: "high" as const };
    waits.track(bot, thread, selection, previous?.id, { unattended: true }, { generation: slot.generation, effectiveModel: "opus" });
    waits.bind(thread, "turn");
    waits.failed(thread, "turn", { resetsAt: state.now + 60_000, model }, "message", [slot.id], slot.loginKey);
    waits.settled(thread, "turn", false);
    return waits.store.all().find(row => row.botId === bot)!;
  };
  return { slots, state, policy, stored, verify, commit, writes, usage, dispatch, handoff, released, hit, open,
    waits: () => waits, reboot: () => { waits = open(); waits.reconcile(); } };
}

it("walks from the failed slot, wrapping once and skipping aliases and other bases", () => {
  const source = makeSlot("work");
  const slots = [source, makeSlot("copy", "work@example.test"), makeSlot("base"), makeSlot("next"), { ...makeSlot("other"), base: "other" }];
  const order = ["base", "work", "copy", "next"];
  const snapshot = orderedLogins(slots, { base: order });
  expect(successors(snapshot, source, new Set([alias(source)])).map(s => s.id)).toEqual(["next", "base"]);
  expect(order).toEqual(["base", "work", "copy", "next"]);
});

it("skips every reserved alias before checking sign-in or usage", async () => {
  const h = fixture(["base", "next", "copy", "last"]);
  h.slots[2] = makeSlot("copy", "next@example.test");
  h.policy('["claude:NEXT@example.test"]');
  h.hit(); await flush();
  expect(new Set(h.verify.mock.calls.map(([slot]) => slot.id))).toEqual(new Set(["base", "last"]));
  expect(h.usage.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["last"]);
  expect(h.writes).toEqual(["last"]);
  expect(h.dispatch.mock.calls[0][0].selection.instanceId).toBe("last");
});

it.each(["{", "null", '["nickname"]', '["other:x@example.test"]'])("fails closed on malformed policy %s", async value => {
  const h = fixture();
  h.policy(value);
  h.hit(); await flush();
  expect(h.usage).not.toHaveBeenCalled();
  expect(h.handoff).not.toHaveBeenCalled();
  expect(h.writes).toEqual([]);
  expect(h.waits().store.all()[0].state).toBe("manual");
});

it.each(["stop", "steer", "main", "choice", "owner", "swap", "generation", "reserve", "deadline"])("loses the claim during a read on %s", async race => {
  const h = fixture();
  h.usage.mockImplementationOnce(async () => {
    if (race === "stop") h.waits().cancel("bot");
    if (race === "steer") h.state.request = "new";
    if (race === "main") h.state.main = "last";
    if (race === "choice") h.state.pending = true;
    if (race === "owner") h.state.owner = "other";
    if (race === "swap") h.slots[1] = makeSlot("next", "replacement@example.test");
    if (race === "generation") h.slots[1].generation++;
    if (race === "reserve") h.policy('["claude:next@example.test"]');
    if (race === "deadline") h.state.now += 31_000;
    return { report: capacity(h.state.now), retryAt: 0 };
  });
  h.hit(); await flush();
  expect(h.usage).toHaveBeenCalledOnce();
  expect(h.commit).not.toHaveBeenCalled();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.handoff).not.toHaveBeenCalled();
});

it.each(["before", "after"])("recovers a crash %s Main mutation as manual on the original login", async stage => {
  const h = fixture();
  h.commit.mockImplementationOnce(async (id, guard) => {
    expect(guard()).toBe(true);
    if (stage === "after") h.state.main = id;
    h.reboot();
    throw new Error("process stopped");
  });
  const row = h.hit(); await flush();
  h.state.now = row.nextCheckAt;
  await h.waits().tick();
  expect(h.waits().store.get(row.id)).toMatchObject({ state: "manual", selection: { instanceId: "base" }, loginKey: "key-base" });
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.state.main).toBe(stage === "before" ? "base" : "next");
});

it.each(["claim", "rekey"])("sends nothing after a failed %s save", async stage => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const h = fixture();
  h.state.fail = stage === "claim";
  h.commit.mockImplementationOnce(async (id, guard) => {
    expect(guard()).toBe(true);
    h.state.main = id;
    h.state.fail = true;
  });
  h.hit(); await flush();
  expect(h.state.main).toBe(stage === "claim" ? "base" : "next");
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits().held("bot")).toBe(false);
});

it("blocks competing bots, preserving a displaced wait as manual without rebinding", async () => {
  const h = fixture();
  const first = h.hit(undefined, "other", true, true);
  await flush();
  expect(h.waits().store.get(first.id)?.state).toBe("waiting");
  h.hit();
  await flush();
  expect(h.writes).toEqual(["next"]);
  expect(h.waits().store.get(first.id)).toMatchObject({ state: "manual", loginKey: "key-base" });
  h.waits().reconcile();
  expect(h.waits().store.get(first.id)?.state).toBe("manual");
  h.hit(undefined, "third"); await flush();
  expect(h.writes).toEqual(["next"]);
  expect(h.dispatch).toHaveBeenCalledOnce();
});

it.each(["swap", "reserve"])("guards the provider write after a %s in startup", async change => {
  const h = fixture();
  h.dispatch.mockImplementationOnce(async row => {
    if (change === "swap") h.slots[1].loginKey = "changed";
    else h.policy('["claude:next@example.test"]');
    expect(h.waits().canDispatch(row.id, row.selection)).toBe(false);
  });
  const row = h.hit(); await flush();
  expect(h.writes).toEqual(["next"]);
  expect(h.waits().store.get(row.id)?.state).toBe("manual");
  expect(h.released).toHaveBeenCalledOnce();
});

it("retains the last cap after four hops and never starts a second circuit on reboot or reset", async () => {
  const h = fixture(["base", "a", "b", "c", "d"]);
  const first = h.hit();
  for (const id of ["a", "b", "c", "d"]) {
    await flush();
    const row = h.waits().store.get(first.id)!;
    expect(row).toMatchObject({ state: "dispatching", attempts: 0, probe: 0, resetsAt: null, requiredWindows: [],
      expiresAt: first.expiresAt, origin: first.origin, selection: { ...first.selection, instanceId: id } });
    h.hit(row);
  }
  await flush();
  expect(h.writes).toEqual(["a", "b", "c", "d"]);
  expect(h.handoff).toHaveBeenCalledOnce();
  const last = h.waits().store.get(first.id)!;
  expect(last).toMatchObject({ state: "waiting", attempts: 0, requiredWindows: ["d"], loginKey: "key-d" });
  h.reboot();
  h.state.now = last.nextCheckAt;
  h.usage.mockImplementationOnce(async () => {
    const report = capacity(h.state.now);
    report.windows.push({ id: "d", usedPercent: 4, resetsAt: null });
    return { report, retryAt: 0 };
  });
  await h.waits().tick();
  const retry = h.waits().store.get(first.id)!;
  expect(retry.attempts).toBe(1);
  h.hit(retry);
  await flush();
  expect(h.dispatch).toHaveBeenCalledTimes(5);
  expect(h.handoff).toHaveBeenCalledOnce();
  expect(h.writes).toHaveLength(4);
  expect(h.waits().store.get(first.id)?.state).toBe("waiting");
});

it("a dated model cap can hand off in Auto but never reads or moves Main", async () => {
  const h = fixture();
  h.hit(undefined, "bot", true); await flush();
  expect(h.handoff).toHaveBeenCalledOnce();
  expect(h.usage).not.toHaveBeenCalled();
  expect(h.writes).toEqual([]);
});

it("requires recent, complete, applicable target evidence with a stored veto", () => {
  const now = 1_800_000_000_000;
  const report = capacity(now);
  const ok = (input: typeof report & { singleWindow?: true }, stored?: typeof report, engine: Login["engine"] = "claude") =>
    hasCapacity({ report: input, stored, retryAt: 0 }, "opus", now - 100, now, engine);
  expect(ok(capacity(now + 1))).toBe(false);
  expect(ok(capacity(now - 101))).toBe(false);
  const full = capacity(now);
  full.windows[0].usedPercent = 100;
  expect(ok(report, full)).toBe(false);
  expect(ok(full)).toBe(false);
  const single = { ...report, windows: report.windows.slice(1), singleWindow: true as const };
  expect(ok(single)).toBe(false);
  expect(ok(single, undefined, "codex")).toBe(true);
  report.windows.push({ id: "seven_day_sonnet", usedPercent: 100, resetsAt: null });
  expect(ok(report)).toBe(true);
  report.windows[1].usedPercent = NaN;
  expect(ok(report)).toBe(false);
});

it("a reservation added after reboot prevents even the delayed usage read", async () => {
  const h = fixture(["base"]);
  const row = h.hit();
  await flush();
  h.reboot();
  h.policy('["claude:base@example.test"]');
  h.state.now = row.nextCheckAt;
  await h.waits().tick();
  expect(h.waits().store.get(row.id)?.state).toBe("manual");
  expect(h.usage).not.toHaveBeenCalled();
  expect(h.dispatch).not.toHaveBeenCalled();
});

it("a new cap never opens a second circuit after an ordinary reset retry", async () => {
  const h = fixture(["base"]);
  const row = h.hit();
  await flush();
  h.slots.push(makeSlot("available"));
  h.state.now = row.nextCheckAt;
  h.usage.mockImplementationOnce(async () => {
    const report = capacity(h.state.now);
    report.windows.push({ id: "base", usedPercent: 0, resetsAt: null });
    return { report, retryAt: 0 };
  });
  await h.waits().tick();
  expect(h.dispatch).toHaveBeenCalledOnce();
  h.hit(h.waits().store.get(row.id));
  await flush();
  expect(h.writes).toEqual([]);
  expect(h.waits().store.get(row.id)?.state).toBe("waiting");
});

it("honors a newer spent window that lands in the Main queue", async () => {
  const h = fixture();
  h.stored.mockImplementationOnce(() => {
    const report = capacity(++h.state.now);
    report.windows[0].usedPercent = 100;
    return report;
  });
  const row = h.hit();
  await flush();
  expect(h.writes).toEqual([]);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.waits().store.get(row.id)?.state).toBe("manual");
});
