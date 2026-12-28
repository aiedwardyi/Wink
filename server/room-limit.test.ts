import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { askLimitLine, askLimitReset, askLimitWhy, askWhyFits, formatAskReset } from "../shared/ask-end.ts";
import { orderedLogins, permitted, type Login, type Rotation } from "./limit-rotation.ts";
import { LimitWaits } from "./limit-wait.ts";
import { LimitWaitStore, type LimitWait } from "./limit-wait-store.ts";
import { createRoomLimits } from "./room-limit.ts";
import type { BotRecord } from "./store.ts";
import { deferred } from "./testing/fragile.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) removeTestData(dir);
});

const slot = (id: string, email = `${id}@example.test`, engine: Login["engine"] = "claude", base = "claude"): Login => ({
  id,
  base,
  engine,
  generation: id === base ? 0 : 1,
  identity: createHash("sha256").update(email).digest("hex"),
  loginKey: `key-${id}`,
});

const capacity = (at: number, usedPercent = 10, resetsAt: number | null = at + 3_600_000) => ({
  observedAt: new Date(at).toISOString(),
  windows: ["five_hour", "seven_day"].map((id) => ({ id, usedPercent, resetsAt })),
});

function harness(ids = ["claude", "claude-2", "claude-3"]) {
  const dir = createFixtureHome("room-limit-unit-");
  dirs.push(dir);
  const waitsFile = join(dir, "limit-waits.json");
  const state = {
    now: 1_800_000_000_000,
    main: ids[0]!,
    busySlots: new Set<string>(),
    live: true,
    requestRev: 0,
  };
  const slots = ids.map((id) => slot(id));
  const commits: string[] = [];
  const storedById = new Map<string, ReturnType<typeof capacity>>();
  let usageHandler: (row: LimitWait) => Promise<{ report?: ReturnType<typeof capacity>; error?: string; retryAt: number; stored?: ReturnType<typeof capacity> }> =
    async () => ({ report: capacity(state.now, 10), retryAt: state.now + 30_000 });

  // SAFETY: unit test stub supplies every BotRecord field createRoomLimits reads.
  const bot = (): BotRecord => ({
    id: "bot",
    name: "Scout",
    threadId: "private-thread",
    color: "white",
    createdAt: 1,
    computer: "off",
    resumeCursors: {},
    modelSelection: { instanceId: "claude", model: "opus", mode: "pinned" },
  }) as BotRecord;

  const login = (id: string) => slots.find((s) => s.id === id);
  const rotation: Rotation = {
    snapshot: () => orderedLogins(structuredClone(slots), { claude: ids }),
    login,
    allowed: (s) => permitted(dir, s),
    eligible: () => true,
    stored: (id) => storedById.get(id),
    verify: async () => true,
    main: () => state.main,
    current: (row, mainId = row.selection.instanceId) => state.main === mainId && row.botId === "bot",
    control: (row, target) => `${state.requestRev}:${row.origin.roomLimitId ?? row.threadId}:${target.id}`,
    commit: async (id, guard) => {
      if (!guard()) throw new Error("stale");
      commits.push(id);
      state.main = id;
    },
    label: (s) => s.id,
  };

  let waits!: LimitWaits;
  const rooms = createRoomLimits({
    bot: (id) => (id === "bot" ? bot() : undefined),
    controlKey: (_b, instanceId, independent, threadId, anchor) =>
      independent ? `${state.requestRev}:${anchor}` : `${state.requestRev}:${anchor ?? threadId}:${instanceId ?? state.main}`,
    busy: (s) => state.busySlots.has(s),
    limitWaits: () => waits,
  });

  waits = new LimitWaits({
    store: new LimitWaitStore(waitsFile),
    now: () => state.now,
    deviceId: () => "pc-1",
    rotation,
    current: (botId, instanceId, scope) => {
      if (scope?.origin?.roomLimitId) return rooms.current(botId, instanceId, scope);
      return {
        threadId: "private-thread",
        controlKey: `${state.requestRev}:private-thread:${instanceId ?? state.main}`,
        requestKey: `${state.requestRev}:private-thread`,
        busy: false,
      };
    },
    usage: (row) => usageHandler(row),
    dispatch: (row, prompt) => rooms.dispatch(row, prompt),
    released: (row, detail) => rooms.released(row, detail),
  });

  const startRoom = (id = "ask-1", threadId = "room-thread", slotId = threadId, instanceId = state.main) => {
    rooms.prepare(id, { botId: "bot", slot: slotId, roomThreadId: threadId, readOnly: false, isLive: () => state.live });
    const selection = { instanceId, model: "opus", mode: "pinned" as const };
    const found = login(instanceId)!;
    waits.track("bot", slotId, selection, undefined, { roomLimitId: id }, { loginKey: found.loginKey, generation: found.generation, effectiveModel: "opus" });
    waits.bind(slotId, "t1");
    return selection;
  };

  return {
    dir, state, slots, commits, storedById, waits, rooms, startRoom,
    setUsage: (fn: typeof usageHandler) => { usageHandler = fn; },
  };
}

it("cancels a mid-scan room ask without committing Main or marking it exhausted", async () => {
  const h = harness(["claude", "claude-2"]);
  const gate = deferred<{ report: ReturnType<typeof capacity>; retryAt: number }>();
  h.setUsage(() => gate.promise);
  h.startRoom("ask-1", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: h.state.now + 3_600_000 }, "err-1", ["five_hour"], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);
  expect(h.rooms.holdingId("ask-1")).toBe(true);

  const pending = h.rooms.waitNext("ask-1");
  h.rooms.cancelThread("room-1");
  expect(await pending).toBeNull();
  gate.resolve({ report: capacity(h.state.now, 10), retryAt: h.state.now + 30_000 });
  await new Promise<void>((done) => setImmediate(done));

  expect(h.commits).toEqual([]);
  expect(h.rooms.exhausted("ask-1")).toBeUndefined();
  expect(h.waits.store.all()).toEqual([]);
});

it("keeps a private 1:1 wait and a room ask scan isolated from each other's cancellation", async () => {
  const h = harness(["claude", "claude-2"]);
  // Seed a 1:1 waiting row on the same bot.
  const privateRow: LimitWait = {
    id: "w-private",
    botId: "bot",
    threadId: "private-thread",
    messageId: "m-priv",
    turnId: "t-priv",
    selection: { instanceId: "claude", model: "opus", mode: "pinned" },
    controlKey: "0:private-thread:claude",
    requestKey: "0:private-thread",
    loginKey: "key-claude",
    generation: 0,
    ownerDeviceId: "pc-1",
    origin: {},
    requiredWindows: ["five_hour"],
    resetsAt: h.state.now + 3_600_000,
    weekly: false,
    nextCheckAt: h.state.now + 3_630_000,
    probe: 0,
    attempts: 0,
    state: "waiting",
    createdAt: h.state.now,
    expiresAt: h.state.now + 86_400_000,
  };
  h.waits.store.set(privateRow);

  const gate = deferred<{ report: ReturnType<typeof capacity>; retryAt: number }>();
  h.setUsage(() => gate.promise);
  h.startRoom("ask-1", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: h.state.now + 3_600_000 }, "err-1", ["five_hour"], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);

  // Cancelling private waits does not disturb the active room scan.
  h.waits.cancel("bot", undefined, false, (row) => !row.origin.roomLimitId);
  expect(h.waits.store.get("w-private")).toBeUndefined();
  expect(h.rooms.holdingId("ask-1")).toBe(true);

  const waiting = h.rooms.waitNext("ask-1");
  gate.resolve({ report: capacity(h.state.now, 10), retryAt: h.state.now + 30_000 });
  const next = await waiting;
  expect(next?.row.selection.instanceId).toBe("claude-2");

  // Cancelling the room ask does not touch a newly added private wait.
  h.waits.store.set(privateRow);
  h.rooms.cancelSlot("room-1");
  expect(h.waits.store.get("w-private")?.state).toBe("waiting");
});

it("reports the earliest future reset time across all exhausted sign-ins, or null when none is known", async () => {
  const h = harness(["claude", "claude-2", "claude-3"]);
  const t1 = h.state.now + 5 * 3_600_000;
  const t2 = h.state.now + 2 * 3_600_000;
  const t3 = h.state.now + 8 * 3_600_000;
  h.setUsage(async (row) => ({
    report: capacity(h.state.now, 100, row.selection.instanceId === "claude-2" ? t2 : t3),
    retryAt: h.state.now + 30_000,
  }));
  h.startRoom("ask-1", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: t1 }, "err-1", ["five_hour"], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);

  expect(await h.rooms.waitNext("ask-1")).toBeNull();
  expect(h.rooms.exhausted("ask-1")).toEqual({ resetsAt: t2 });
  expect(h.waits.store.all()).toEqual([]);

  // Unknown reset across every sign-in -> resetsAt: null.
  h.setUsage(async () => ({ report: capacity(h.state.now, 100, null), retryAt: h.state.now + 30_000 }));
  h.startRoom("ask-2", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: null }, "err-2", ["five_hour"], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);

  expect(await h.rooms.waitNext("ask-2")).toBeNull();
  expect(h.rooms.exhausted("ask-2")).toEqual({ resetsAt: null });
});

it("does not hold or mark exhausted on a non-limit failure", async () => {
  const h = harness(["claude", "claude-2"]);
  h.startRoom("ask-1", "room-1");
  h.waits.settled("room-1", "t1", false, false);

  expect(h.rooms.holdingId("ask-1")).toBe(false);
  expect(await h.rooms.waitNext("ask-1")).toBeNull();
  expect(h.rooms.exhausted("ask-1")).toBeUndefined();
});

it("skips a reserved sign-in and moves to the next unreserved one", async () => {
  const h = harness(["claude", "claude-2", "claude-3"]);
  writeFileSync(join(h.dir, "reserved-logins.json"), JSON.stringify(["claude:claude-2@example.test"]));
  h.startRoom("ask-1", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: h.state.now + 3_600_000 }, "err-1", ["five_hour"], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);

  const next = await h.rooms.waitNext("ask-1");
  expect(next?.row.selection.instanceId).toBe("claude-3");
  expect(h.commits).toEqual(["claude-3"]);
});

it("re-scans cleanly if Main moves before the room continuation dispatches", async () => {
  const h = harness(["claude", "claude-2", "claude-3"]);
  h.startRoom("ask-1", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: h.state.now + 3_600_000 }, "err-1", ["five_hour"], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);

  const first = await h.rooms.waitNext("ask-1");
  expect(first?.row.selection.instanceId).toBe("claude-2");

  // Main moved elsewhere before Attempt 2 dispatched; canDispatch starts a re-scan.
  h.state.main = "claude-3";
  expect(h.waits.canDispatch(first!.row.id, first!.row.selection, first!.row)).toBe(false);
  const second = await h.rooms.waitNext("ask-1");
  expect(second?.row.selection.instanceId).toBe("claude-3");
});

it("keeps an unavailable plan separate from a used-up week in the room", async () => {
  const h = harness(["claude"]);
  h.startRoom("ask-1", "room-1");
  h.waits.failed("room-1", "t1", { resetsAt: null, planModel: true }, "err-1", [], "key-claude", "opus");
  h.waits.settled("room-1", "t1", false, false);
  await new Promise<void>(done => setImmediate(done));
  const failure = h.rooms.exhausted("ask-1");
  expect(failure).toEqual({ resetsAt: null, planModel: true });
  expect(askLimitWhy(failure)).toBe("plan-model");
  expect(askLimitLine("Bot", failure)).not.toMatch(/used up|again later/);
});

it("encodes, parses, validates, and formats ask limit reasons cleanly", () => {
  const reset = new Date(2026, 11, 21, 3, 0, 0, 0).getTime();
  expect(askLimitWhy(reset)).toBe(`limit:${reset}`);
  expect(askLimitWhy(null)).toBe("limit");
  expect(askLimitWhy(0)).toBe("limit");
  expect(askLimitReset(`limit:${reset}`)).toBe(reset);
  expect(askLimitReset("limit")).toBeNull();
  expect(askLimitReset("limit:bad")).toBeUndefined();
  expect(askLimitReset("timeout")).toBeUndefined();
  expect(askWhyFits("failed", "limit")).toBe(true);
  expect(askWhyFits("failed", `limit:${reset}`)).toBe(true);
  expect(askWhyFits("failed", "limit:bad")).toBe(false);
  expect(askWhyFits("cancelled", "limit")).toBe(false);
  expect(askLimitLine("RAG", reset)).toBe(`RAG can't reply right now: its AI plan is used up until ${formatAskReset(reset, "en")}.`);
  expect(askLimitLine("RAG", null)).toBe("RAG can't reply right now: its AI plan is used up. Try again later.");
});

it("stopping one bot of a group leaves another bot's wait for a sign-in alone", () => {
  const h = harness(["claude", "claude-2"]);
  h.setUsage(() => new Promise(() => {}));
  for (const [ask, slotId] of [["ask-1", "room-1"], ["ask-2", "room-reply-2"]] as const) {
    h.startRoom(ask, "room-1", slotId);
    h.waits.failed(slotId, "t1", { resetsAt: h.state.now + 3_600_000 }, ask, ["five_hour"], "key-claude", "opus");
    h.waits.settled(slotId, "t1", false, false);
  }
  expect([h.rooms.holdingId("ask-1"), h.rooms.holdingId("ask-2")]).toEqual([true, true]);
  h.rooms.cancelSlot("room-reply-2");
  expect([h.rooms.holdingId("ask-1"), h.rooms.holdingId("ask-2")]).toEqual([true, false]);
});
