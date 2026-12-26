import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { writeFileAtomic } from "./atomic.ts";
import { subscriptionLabel } from "./limit-handoff.ts";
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

it("names a private continuation without putting either sign-in name into a room", () => {
  const login = makeSlot("next");
  const named = { number: 2, nickname: "Studio" };
  const unnamed = { number: 2, nickname: null };
  const email = "person@example.com";
  const room = { origin: { roomLimitId: "room" } };
  expect(subscriptionLabel(login, { origin: {} }, named, email)).toBe("Studio");
  expect(subscriptionLabel(login, { origin: {} }, unnamed, email)).toBe(email);
  expect(subscriptionLabel(login, { origin: {} }, unnamed, "Organization")).toBe("Claude 2");
  expect(subscriptionLabel(login, room, named, email)).toBe("Claude 2");
  expect(subscriptionLabel(login, room, unnamed, email)).toBe("Claude 2");
  expect(subscriptionLabel(login, undefined, named, email)).toBe("Claude 2");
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
  const state = { main: "base", now: 1_800_000_000_000, request: "instruction", owner: "device", fail: false, pending: false, busy: false };
  const slots = ids.map(id => makeSlot(id));
  const writes: string[] = [];
  const unpaid = new Set<string>();
  const login = (id: string, refused?: boolean) => slots.find(slot => slot.id === id && (refused || !unpaid.has(id)));
  const verify = vi.fn(async (_slot: Login) => true);
  const commit = vi.fn(async (id: string, guard: () => boolean) => {
    if (!guard()) throw new Error("stale");
    writes.push(id);
    state.main = id;
  });
  const stored = vi.fn(() => capacity(state.now));
  const rotation: Rotation = {
    stored,
    snapshot: refused => structuredClone(slots.filter(slot => login(slot.id, slot.id === refused))), login, verify, commit,
    allowed: slot => permitted(dir, slot), eligible: () => true,
    main: () => state.main,
    current: (row, main = row.selection.instanceId) => !state.pending && state.main === main,
    control: (_row, target) => state.request + target.id,
    label: slot => slot.id,
  };
  const dispatch = vi.fn(async (_row: LimitWait) => {});
  const released = vi.fn();
  const changed = vi.fn<NonNullable<ConstructorParameters<typeof LimitWaits>[0]["changed"]>>();
  const handoff = vi.fn<NonNullable<ConstructorParameters<typeof LimitWaits>[0]["handoff"]>>();
  const usage = vi.fn(async (_row: LimitWait) => ({ report: capacity(state.now), retryAt: 0 }));
  const open = () => new LimitWaits({
    store: new LimitWaitStore(file, (...args) => {
      if (state.fail) throw new Error("disk full");
      writeFileAtomic(...args);
    }),
    current: botId => ({ threadId: botId + "-thread", controlKey: state.request + state.main, requestKey: state.request, busy: state.busy }),
    now: () => state.now, deviceId: () => state.owner, usage, dispatch, rotation, released, changed, handoff,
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
  const refuse = (previous?: LimitWait, model = "opus") => {
    const slot = login(state.main)!;
    unpaid.add(slot.id);
    waits.track("bot", "bot-thread", previous?.selection ?? { instanceId: slot.id, mode: "automatic", model, effort: "high" }, previous?.id, {},
      { generation: slot.generation, loginKey: slot.loginKey, effectiveModel: model });
    waits.bind("bot-thread", "turn");
    waits.failed("bot-thread", "turn", { resetsAt: null, refused: true }, "message", []);
    waits.settled("bot-thread", "turn", false);
    return waits.store.all()[0];
  };
  return { rotation, slots, unpaid, state, policy, stored, verify, commit, writes, usage, dispatch, handoff, released, changed, hit, refuse, open,
    waits: () => waits, reboot: () => { waits = open(); waits.reconcile(); } };
}

it("carries a teammate's job and its limits to the next sign-in", async () => {
  const h = fixture();
  const waits = h.waits();
  const origin = { peerTaskId: "job", commsDepth: 1, commsRoot: "root", commsAsk: true, ownerChats: true, peerForum: { scope: "private" as const, sourceThreadId: "asker" } };
  waits.track("bot", "bot-thread", { instanceId: "base", mode: "automatic", model: "opus" }, undefined, origin, { generation: 0 });
  waits.bind("bot-thread", "turn");
  expect(waits.peerTask("bot-thread", "an older turn")).toBeUndefined();
  expect(waits.peerTask("bot-thread", "turn")).toBe("job");
  waits.failed("bot-thread", "turn", { resetsAt: h.state.now + 60_000 }, "message", [], "key-base");
  waits.settled("bot-thread", "turn", false);
  expect(waits.moving("bot-thread", "job")).toBe(true);
  expect(waits.moving("bot-thread", "another job")).toBe(false);
  await flush();
  expect(h.dispatch.mock.calls.map(([row]) => row.origin)).toEqual([origin]);
  h.reboot();
  expect(h.waits().store.all().map((row) => row.origin)).toEqual([origin]);
});

it("tells which ended turn moves, and which one the next turn goes on with", async () => {
  const h = fixture();
  const waits = h.waits();
  const selection = { instanceId: "base", mode: "automatic" as const, model: "opus" };
  const start = (turnId: string, waitId?: string) => {
    waits.track("bot", "bot-thread", selection, waitId, {}, { generation: 0 });
    waits.bind("bot-thread", turnId);
  };
  start("spent");
  waits.failed("bot-thread", "spent", { resetsAt: h.state.now + 60_000 }, "message", [], "key-base");
  waits.settled("bot-thread", "spent", false);
  expect(waits.moving("bot-thread", undefined, "spent")).toBe(true);
  start("alarm");
  expect(waits.resumes("bot-thread")).toBeUndefined();
  waits.settled("bot-thread", "alarm", true);
  expect(waits.moving("bot-thread", undefined, "alarm")).toBe(false);
  expect(waits.moving("bot-thread", undefined, "spent")).toBe(true);
  await flush();
  start("next", h.dispatch.mock.calls[0]![0].id);
  expect(waits.resumes("bot-thread")).toBe("spent");
});

describe("a first signed-out answer", () => {
  function reject(accepted = false, origin: LimitWait["origin"] = {}) {
    const h = fixture();
    const waits = h.waits();
    const source = h.slots[0];
    waits.track("bot", "bot-thread", { instanceId: source.id, mode: "pinned", model: "opus" }, undefined, origin, { generation: source.generation, loginKey: source.loginKey });
    waits.bind("bot-thread", "turn");
    h.rotation.signedOut = id => id === source.id ? source : undefined;
    h.rotation.login = id => h.slots.find(slot => slot.id === id && slot !== source);
    waits.signedOut("bot-thread", "turn", source.id, "error");
    waits.settled("bot-thread", "turn", false, false, accepted);
    return h;
  }

  it.each([["an unsent", false, true], ["a sent", true, false]])("after %s prompt, a teammate's job moves: %s -> %s", (_prompt, accepted, moves) => {
    const waits = reject(accepted, { peerTaskId: "job" }).waits();
    expect(waits.moving("bot-thread")).toBe(true);
    expect(waits.moving("bot-thread", "job")).toBe(moves);
    expect(waits.moving("bot-thread", "another job")).toBe(false);
    expect(waits.moving("bot-thread", undefined, "turn")).toBe(true);
    expect(waits.moving("bot-thread", undefined, "another turn")).toBe(false);
  });

  it("refreshes a stale spare and continues an unsent prompt once", async () => {
    const h = reject();
    h.stored.mockReturnValue(capacity(h.state.now - 90 * 60_000));
    h.usage.mockImplementationOnce(async () => {
      const report = capacity(h.state.now);
      report.windows[0].usedPercent = 100;
      return { report, retryAt: 0 };
    });
    await flush();
    expect(h.usage.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["next", "last"]);
    expect(h.writes).toEqual(["last"]);
    expect(h.dispatch.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["last"]);
  });

  it("hands off only after the last sibling is full and never repeats a sent prompt", async () => {
    const h = reject(true);
    h.slots.push({ ...makeSlot("codex"), base: "codex", engine: "codex" });
    h.rotation.main = base => base;
    h.usage.mockImplementation(async row => {
      const report = capacity(h.state.now);
      if (row.selection.instanceId !== "codex") report.windows[0].usedPercent = 100;
      return { report, retryAt: 0 };
    });
    const activate = vi.fn();
    h.handoff.mockImplementation((row, [slot]) => slot && ({
      selection: { ...row.selection, instanceId: slot.id }, loginKey: slot.loginKey, controlKey: slot.id, activate,
    }));
    await flush();
    expect(h.usage.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["next", "last", "codex"]);
    expect(activate).toHaveBeenCalledOnce();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.changed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ signedOut: true, account: "codex" }));
  });

  it.each(["cancel", "manual", "generation"])("abandons a signed-out scan on %s", async action => {
    const h = reject();
    h.usage.mockImplementationOnce(async () => {
      if (action === "cancel") h.waits().cancel("bot");
      if (action === "manual") h.state.main = "last";
      if (action === "generation") h.slots[0].generation++;
      return { report: capacity(h.state.now), retryAt: 0 };
    });
    await flush();
    expect(h.usage).toHaveBeenCalledOnce();
    expect(h.writes).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe("continuing on the next sign-in", () => {
  it("carries the chat through its own Gemini key to login change once", async () => {
    const h = fixture(["base", "next"]);
    for (const slot of h.slots) slot.engine = "gemini";
    Object.assign(h.slots[0], { keyMode: true });
    let auth = "key";
    h.waits().deps.current = (_, id) => ({ threadId: "bot-thread", busy: false, controlKey: h.state.main,
      requestKey: h.state.request + (id === "base" ? auth : id) });
    h.commit.mockImplementationOnce(async (id, guard) => {
      if (!guard()) throw new Error("stale");
      h.state.main = id;
      auth = "login";
      h.slots[0].loginKey = "google";
      h.waits().verifyLogins("base");
      h.waits().reconcile();
    });
    h.refuse(undefined, "gemini-4-neon-medium");
    await flush();
    expect(h.state.main).toBe("next");
    expect(h.dispatch.mock.calls.map(([row]) => [row.selection.instanceId, row.loginKey])).toEqual([["next", "key-next"]]);
  });

  it.each(["gemini", "grok"] as const)("tries the spare %s login before Codex", async engine => {
    const h = fixture(["base"]);
    h.slots.push({ ...makeSlot(engine), base: engine, engine }, { ...makeSlot("spare"), base: engine, engine },
      { ...makeSlot("codex"), base: "codex", engine: "codex" });
    const mains = new Map<string, string>();
    h.rotation.main = base => mains.get(base) ?? base;
    h.rotation.current = (row, id = row.selection.instanceId) => h.rotation.main(h.rotation.login(row.selection.instanceId)!.base) === id;
    h.commit.mockImplementation(async (id, guard) => {
      if (!guard()) throw new Error("stale");
      mains.set(h.rotation.login(id)!.base, id);
    });
    h.rotation.stored = id => {
      const report = capacity(h.state.now);
      if (id === engine) report.windows[1].usedPercent = 100;
      return report;
    };
    h.handoff.mockImplementation((row, slots) => {
      const slot = slots[0];
      if (slot) return { selection: { ...row.selection, instanceId: slot.id }, loginKey: slot.loginKey, controlKey: slot.id, activate() {} };
    });
    h.hit();
    await flush();
    expect(h.dispatch.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["spare"]);
  });

  it.each(["gemini-4-neon-medium", "claude-sonnet-4", "gpt-5"])("uses the Google quota pool for %s", async model => {
    const h = fixture();
    for (const slot of h.slots) slot.engine = "gemini";
    h.rotation.stored = id => {
      const report = capacity(h.state.now);
      report.windows[1].usedPercent = 100;
      const free = (id === "next") === model.startsWith("gemini") ? "gemini" : "3p";
      const poolWindows = ["gemini", "3p"].flatMap(pool => report.windows.map(w =>
        ({ ...w, id: pool + ":" + w.id, usedPercent: pool === free ? 50 : w.usedPercent })));
      return { ...report, poolWindows };
    };
    h.refuse(undefined, model);
    await flush();
    expect(h.dispatch.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["next"]);
  });

  it.each(["in the queue", "after the write", "before sending"])("passes over a replacement that fills up %s", async stage => {
    const h = fixture();
    let spent = false;
    h.rotation.stored = id => {
      const report = capacity(h.state.now);
      if (id === "next" && spent) report.windows[1].usedPercent = 100;
      return report;
    };
    h.commit.mockImplementationOnce(async (id, guard) => {
      spent = stage === "in the queue";
      if (!guard()) throw new Error("stale");
      h.state.main = id;
      spent = stage === "after the write";
    });
    const sent: string[] = [];
    h.dispatch.mockImplementation(async row => {
      spent = true;
      if (h.waits().canDispatch(row.id, row.selection, row)) sent.push(row.selection.instanceId);
      else h.waits().dispatchFailed(row.id, row);
    });
    h.hit();
    await flush();
    expect(sent).toEqual(["last"]);
    expect(h.state.main).toBe("last");
  });
});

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

it("follows Main when it moves during a capacity read", async () => {
  const h = fixture();
  h.usage.mockImplementationOnce(async () => {
    h.state.main = "last";
    return { report: capacity(h.state.now), retryAt: 0 };
  });
  h.hit(); await flush();
  expect(h.dispatch.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["last"]);
  expect(h.writes).toEqual([]);
});

it.each(["stop", "steer", "choice", "owner", "swap", "generation", "reserve", "deadline"])("loses the claim during a read on %s", async race => {
  const h = fixture();
  h.usage.mockImplementationOnce(async () => {
    if (race === "stop") h.waits().cancel("bot");
    if (race === "steer") h.state.request = "new";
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

it.each(["next", "last"])("follows %s if another chat wins the Main write", async main => {
  const h = fixture();
  h.commit.mockImplementationOnce(async (_id, guard) => {
    h.state.main = main;
    if (!guard()) throw new Error("stale");
    throw new Error("duplicate write");
  });
  h.hit(); await flush();
  expect(h.commit).toHaveBeenCalledOnce();
  expect(h.dispatch.mock.calls.map(([row]) => row.selection.instanceId)).toEqual([main]);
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

it("lets three chats continue on one Main write without waiting for another dispatch", async () => {
  const h = fixture();
  let finish!: () => void;
  h.dispatch.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  for (const bot of ["one", "two", "three"]) h.hit(undefined, bot);
  await flush();
  finish();
  expect(h.writes).toEqual(["next"]);
  expect(h.dispatch.mock.calls.map(([row]) => row.botId)).toEqual(["one", "two", "three"]);
  expect(h.usage.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["next", "next", "next"]);
});

it.each(["another chat", "the Usage page"])("resumes a waiting chat on Main changed by %s", async change => {
  const h = fixture();
  const first = h.hit(undefined, "other", true, true);
  await flush();
  expect(h.waits().store.get(first.id)?.state).toBe("waiting");
  if (change === "another chat") h.hit();
  else h.state.main = "next";
  await flush();
  h.waits().reconcile();
  await h.waits().tick();
  await flush();
  expect(h.writes).toEqual(change === "another chat" ? ["next"] : []);
  expect(h.waits().store.get(first.id)).toMatchObject({ state: "dispatching", loginKey: "key-next" });
  expect(h.dispatch.mock.calls.filter(([row]) => row.id === first.id)).toHaveLength(1);
});

it("keeps the original reset when the new Main is also spent", async () => {
  const h = fixture();
  const first = h.hit(undefined, "bot", true, true);
  await flush();
  h.state.main = "next";
  h.usage.mockImplementationOnce(async () => {
    const report = capacity(h.state.now);
    report.windows[0].usedPercent = 100;
    return { report, retryAt: 0 };
  });
  h.waits().reconcile();
  await flush();
  expect(h.waits().store.get(first.id)).toMatchObject({ state: "waiting", nextCheckAt: first.nextCheckAt });
  h.state.now = first.nextCheckAt;
  h.usage.mockImplementationOnce(async () => {
    const report = capacity(h.state.now);
    report.windows.push({ id: "base", usedPercent: 1, resetsAt: null });
    return { report, retryAt: 0 };
  });
  await h.waits().tick();
  expect(h.dispatch.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["base"]);
});

it("checks the new Main first and continues from it if spent", async () => {
  const h = fixture(["base", "next", "last"]);
  h.hit();
  h.state.main = "last";
  h.usage.mockImplementationOnce(async () => {
    const report = capacity(h.state.now);
    report.windows[0].usedPercent = 100;
    return { report, retryAt: 0 };
  });
  await flush();
  expect(h.usage.mock.calls.map(([row]) => row.selection.instanceId)).toEqual(["last", "next"]);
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

it.each([47_000, 3_600_000, 3_600_001, -1])("chooses a login from a reading aged %i ms only within the last hour", async age => {
  const h = fixture(["base", "next"]);
  h.usage.mockResolvedValueOnce({ report: capacity(h.state.now - age), retryAt: 0 });
  h.hit(); await flush();
  expect(h.writes).toEqual(age >= 0 && age <= 3_600_000 ? ["next"] : []);
});

it("requires recent, complete, applicable target evidence with a stored veto", () => {
  const now = 1_800_000_000_000;
  const report = capacity(now);
  const ok = (input: typeof report & { singleWindow?: true }, stored?: typeof report) =>
    hasCapacity({ report: input, stored, retryAt: 0 }, "opus", now);
  expect(ok(capacity(now + 1))).toBe(false);
  expect(ok(capacity(now - 3_600_001))).toBe(false);
  const full = capacity(now);
  full.windows[0].usedPercent = 100;
  expect(ok(report, full)).toBe(false);
  expect(ok(full)).toBe(false);
  const single = { ...report, windows: report.windows.slice(1), singleWindow: true as const };
  expect(ok(single)).toBe(true);
  expect(ok({ ...single, singleWindow: undefined })).toBe(false);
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

it.each([false, true])("follows Main before the write and ignores late failure (still busy %s)", async busy => {
  const h = fixture();
  let reject!: (error: Error) => void;
  h.dispatch.mockImplementationOnce(row => {
    h.state.main = "last";
    h.state.busy = busy;
    expect(h.waits().canDispatch(row.id, row.selection, row)).toBe(false);
    return new Promise<void>((_, fail) => { reject = fail; });
  });
  const row = h.hit();
  await flush();
  if (busy) {
    expect(h.dispatch).toHaveBeenCalledOnce();
    h.state.busy = false;
    h.waits().reconcile();
    await flush();
  }
  expect(h.dispatch.mock.calls.map(([claim]) => claim.selection.instanceId)).toEqual(["next", "last"]);
  const old = h.dispatch.mock.calls[0][0];
  h.waits().dispatchFailed(old.id, old);
  expect(h.waits().canDispatch(old.id, old.selection, old)).toBe(false);
  reject(new Error("old dispatch"));
  await flush();
  expect(h.waits().store.get(row.id)).toMatchObject({ state: "dispatching", selection: { instanceId: "last" } });
  expect(h.writes).toEqual(["next"]);
  expect(h.usage.mock.calls.map(([claim]) => claim.selection.instanceId)).toEqual(["next", "last"]);
});

it.each(["stopped", "changed", "cancelled"])("leaves only the login that rejected the continuation (%s)", async state => {
  const h = fixture();
  h.rotation.stopped = slot => slot.id === "next" && state !== "changed";
  const first = h.hit();
  await flush();
  const waits = h.waits();
  const row = waits.store.get(first.id)!;
  waits.track(row.botId, row.threadId, row.selection, row.id);
  waits.bind(row.threadId, "second");
  waits.signedOut(row.threadId, "second", row.selection.instanceId);
  if (state === "cancelled") waits.cancel(row.botId);
  waits.settled(row.threadId, "second", false);
  expect(waits.moving(row.threadId, undefined, "second")).toBe(state !== "cancelled");
  await flush();
  expect(h.writes).toEqual(state === "stopped" ? ["next", "last"] : ["next"]);
});

it("finishes five chats when Codex Main moves during one Claude choice and another prompt setup", async () => {
  const h = fixture(["base", "next"]);
  for (const id of ["codex", "other"]) h.slots.push({ ...makeSlot(id), base: "codex", engine: "codex" });
  const mains = new Map([["base", "base"], ["codex", "codex"]]);
  const base = (id: string) => h.rotation.login(id)!.base;
  h.rotation.main = id => mains.get(id)!;
  h.rotation.current = (row, id = row.selection.instanceId) => id === mains.get(base(row.selection.instanceId));
  h.commit.mockImplementation(async (id, guard) => {
    if (!guard()) throw new Error("stale");
    h.writes.push(id);
    mains.set(base(id), id);
  });
  h.handoff.mockImplementation((row, slots) => {
    const slot = slots.find(s => s.base === "codex" && s.mainId === mains.get("codex"));
    if (slot) return { selection: { ...row.selection, instanceId: slot.id },
      loginKey: slot.loginKey, controlKey: slot.id, activate() {} };
  });
  let move!: () => void, choosing!: () => void;
  const moving = new Promise<void>(resolve => { move = resolve; });
  const reading = new Promise<void>(resolve => { choosing = resolve; });
  h.usage.mockImplementation(async row => {
    const id = row.selection.instanceId;
    if (id === "other" && row.botId === "D") await moving;
    if (id === "codex" && row.botId === "C") await reading;
    const report = capacity(h.state.now);
    if (id === "next" && row.botId !== "A") report.windows[0].usedPercent = 100;
    return { report, retryAt: 0 };
  });
  const answers: string[] = [];
  const answer = (row: LimitWait) => {
    if (!h.waits().canDispatch(row.id, row.selection, row)) return;
    answers.push(row.botId + ":" + row.selection.instanceId);
    h.waits().started(row.id, row.selection);
    h.waits().track(row.botId, row.threadId, row.selection, row.id);
    h.waits().settled(row.threadId, undefined, true);
  };
  let pending!: LimitWait;
  h.dispatch.mockImplementation(async row => {
    if (row.selection.instanceId === "codex") pending = row;
    else answer(row);
  });
  for (const bot of ["A", "B", "C", "D", "E"]) {
    h.state.main = bot < "D" ? "base" : "codex";
    h.hit(undefined, bot);
  }
  await flush();
  expect(pending.botId).toBe("B");
  expect(h.usage.mock.calls.at(-1)?.[0].selection.instanceId).toBe("codex");
  move();
  await flush();
  choosing();
  answer(pending);
  await flush();
  expect(h.writes).toEqual(["next", "other"]);
  expect(answers.sort()).toEqual(["A:next", "B:other", "C:other", "D:other", "E:other"]);
  expect(h.waits().store.all()).toEqual([]);
});

it("moves on from a refused sign-in and never waits for it", async () => {
  const h = fixture(["base", "next"]);
  h.refuse(); await flush();
  const row = h.waits().store.all()[0];
  expect(h.writes).toEqual(["next"]);
  expect([h.waits().held("bot", "bot-thread"), h.waits().held("bot", "routine-thread")]).toEqual([true, false]);
  expect(h.changed.mock.calls.filter(([, view]) => view)).toEqual([]);
  h.waits().started(row.id, row.selection);
  expect(h.changed.mock.lastCall?.[1]).toMatchObject({ state: "dispatching", account: "next" });
  h.refuse(row); await flush();
  expect(h.waits().store.get(row.id)?.state).toBe("manual");
  expect(h.changed.mock.lastCall?.[1]).toBeUndefined();
  expect(h.waits().held("bot")).toBe(false);
  expect(h.dispatch).toHaveBeenCalledOnce();
});

it("passes over a spent sign-in of an AI that has no live usage read", async () => {
  const h = fixture(["base", "next", "last"]);
  for (const slot of h.slots) slot.engine = "grok";
  h.rotation.stored = id => {
    const report = capacity(h.state.now);
    if (id === "next") report.windows[1].usedPercent = 100;
    return report;
  };
  h.refuse(); await flush();
  expect(h.usage).not.toHaveBeenCalled();
  expect(h.writes).toEqual(["last"]);
});

it("moves on when the sign-in it waited for is refused", async () => {
  const h = fixture(["base", "next"]);
  let usedPercent = 100;
  h.usage.mockImplementation(async () => {
    const report = capacity(h.state.now);
    report.windows.push({ id: "base", usedPercent, resetsAt: null });
    return { report, retryAt: 0 };
  });
  const row = h.hit(); await flush();
  usedPercent = 10;
  h.state.now = row.nextCheckAt;
  await h.waits().tick();
  h.refuse(h.waits().store.get(row.id)); await flush();
  expect(h.dispatch.mock.calls.map(([sent]) => sent.selection.instanceId)).toEqual(["base", "next"]);
});

it("shows no wait for a refused sign-in after a restart", async () => {
  const h = fixture(["base", "next"]);
  const row = h.refuse(); await flush();
  h.waits().started(row.id, h.waits().store.get(row.id)!.selection);
  h.reboot();
  expect(h.waits().store.get(row.id)?.state).toBe("manual");
  expect(h.changed.mock.lastCall?.[1]).toBeUndefined();
  h.state.now += 24 * 3_600_000;
  await h.waits().tick();
  expect(h.dispatch).toHaveBeenCalledOnce();
});

it("skips a sign-in that turned unpaid while the chat was working", async () => {
  const h = fixture(["base", "next", "last", "spare"]);
  const row = h.refuse(); await flush();
  h.unpaid.add("last");
  h.hit(h.waits().store.get(row.id)); await flush();
  expect(h.writes).toEqual(["next", "spare"]);
});
