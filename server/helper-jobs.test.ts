import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { helperJobs } from "./helper-jobs.ts";

const host = { roomId: "work", personId: "host", botId: "pixel" };
const guest = { roomId: "work", personId: "ben", botId: "mochi" };

it("keeps the connected helper through a jump on the host", () => {
  const db = new DatabaseSync(":memory:");
  const at = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  try {
    const jobs = helperJobs(db, { member: () => true, owns: () => true });
    jobs.reserve(host, "r1", "Home");
    jobs.take(host, "r1");
    jobs.started(host, "r1");
    expect(jobs.active()).toBe(1);
    clock.mockReturnValue(at + 8 * 86_400_000);
    expect(jobs.expire().size).toBe(0);
    expect(jobs.active()).toBe(1);
  } finally {
    clock.mockRestore();
    db.close();
  }
});

it("reopens without replaying a claim and measures initialization and ordinary reads", () => {
  const file = join(tmpdir(), randomUUID() + ".db");
  let db = new DatabaseSync(file);
  const access = { member: () => true, owns: () => true };
  try {
    const start = performance.now();
    const jobs = helperJobs(db, access);
    const init = performance.now() - start;
    db.exec("BEGIN");
    for (let i = 0; i < 25; i++) {
      const id = "r" + i;
      jobs.reserve(host, id, "Home");
      jobs.take(host, id);
      jobs.started(host, id);
      jobs.exited(host, id, 0);
    }
    db.exec("COMMIT");
    jobs.reserve(host, "active", "Home");
    jobs.take(host, "active", "run");
    jobs.receipt("pixel", "pane", "run", "start");
    db.close();
    db = new DatabaseSync(file);
    const reopen = performance.now();
    const next = helperJobs(db, access);
    const opened = performance.now() - reopen;
    expect(next.take(host, "active")).toBe(false);
    expect(next.read(guest)).toHaveLength(21);
    expect(next.read(guest, "active")).toEqual([expect.objectContaining({ state: "unreachable" })]);
    expect(next.read(guest, "r0")).toEqual([expect.objectContaining({ state: "done" })]);
    expect(next.read({ ...guest, roomId: "other" }, "active")).toEqual([]);
    const readStart = performance.now();
    for (let i = 0; i < 500; i++) next.read(guest);
    const mean = (performance.now() - readStart) / 500;
    const byId = performance.now();
    for (let i = 0; i < 500; i++) next.read(guest, "r0");
    const lookup = (performance.now() - byId) / 500;
    console.info("Helper registry ms", { init, opened, mean, lookup });
  } finally {
    db.close();
    unlinkSync(file);
  }
});

it("binds a run to one pane and keeps its last confirmation across a silent disconnect", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let now = 100;
    const access = { member: () => true, owns: () => true };
    const jobs = helperJobs(db, access, () => now);
    jobs.reserve(host, "first", "Home");
    jobs.reserve(host, "second", "Home", "first");
    expect(jobs.take(host, "first", "run")).toBe(true);
    expect(jobs.receipt("mochi", "pane", "run", "start")).toBeUndefined();
    expect(jobs.receipt("pixel", "pane", "run", "exit", 0)).toBeUndefined();
    expect(jobs.receipt("pixel", "pane", "run", "start")).toBe("work");
    expect(jobs.receipt("pixel", "other", "run", "exit", 0)).toBeUndefined();
    now = 30000;
    jobs.receipt("pixel", "pane", "run", "pulse");
    now += 91000;
    expect([...jobs.expire()]).toEqual(["work"]);
    expect(jobs.read(guest)[0]).toMatchObject({ state: "unreachable", at: 30000 });
    const restarted = helperJobs(db, access, () => now);
    expect(restarted.receipt("pixel", "pane", "run", "exit", 7)).toBe("work");
    expect(restarted.receipt("pixel", "pane", "run", "exit", 7)).toBe("work");
    expect(restarted.receipt("pixel", "pane", "run", "exit", 0)).toBeUndefined();
    expect(restarted.read(guest)[0]?.state).toBe("failed");
    expect(restarted.take(host, "second")).toBe(false);
  } finally {
    db.close();
  }
});

it.each([[host, guest], [guest, host]])("isolates shared job status started by %o", (owner, peer) => {
  const db = new DatabaseSync(":memory:");
  const members = new Set(["host", "ben"]);
  const access = {
    member: (room: string, person: string) => ["work", "other"].includes(room) && members.has(person),
    owns: (_room: string, person: string, bot: string) => [host, guest].some(s => s.personId === person && s.botId === bot),
  };
  try {
    const jobs = helperJobs(db, access, () => 110);
    expect(jobs.reserve(owner, "one", "Home")).toBe(true);
    expect(jobs.reserve(owner, "two", "Home", "one")).toBe(true);
    expect(jobs.started(owner, "one")).toBe(false);
    expect(jobs.take(owner, "one")).toBe(true);
    expect(jobs.exited(owner, "one", 0)).toBe(false);
    expect(jobs.started(owner, "one")).toBe(true);
    expect(jobs.take(owner, "two")).toBe(false);
    expect(jobs.exited(peer, "one", 0)).toBe(false);
    expect(jobs.read(peer)[0]?.state).toBe("working");
    jobs.disconnected(owner, "one");
    expect(jobs.read(peer)[0]?.state).toBe("unreachable");
    expect(jobs.exited(owner, "one", 0)).toBe(true);
    const replay = helperJobs(db, access, () => 110);
    expect(replay.exited(owner, "one", 0)).toBe(false);
    expect(replay.read(peer)).toEqual([
      { id: "one", botId: owner.botId, pc: "Home", state: "done", at: 110 },
      { id: "two", botId: owner.botId, pc: "Home", state: "queued", at: 110, after: "one" },
    ]);
    expect(replay.take(owner, "two")).toBe(true);
    expect(jobs.take(owner, "two")).toBe(false);
    const person = { roomId: peer.roomId, personId: peer.personId };
    expect(jobs.read(person)).toHaveLength(2);
    expect(jobs.read({ ...peer, roomId: "other" })).toEqual([]);
    expect(jobs.read({ ...peer, botId: "unrelated" })).toEqual([]);
    expect(jobs.read({ ...peer, botId: owner.botId })).toEqual([]);
    expect(jobs.reserve({ ...peer, botId: owner.botId }, "fake", "Home")).toBe(false);
    members.delete(peer.personId);
    expect(jobs.read(person)).toEqual([]);
    expect(jobs.read(peer)).toEqual([]);
    members.add(peer.personId);
    members.delete(owner.personId);
    expect(jobs.read(peer)).toEqual([]);
  } finally {
    db.close();
  }
});

it("keeps a running helper reachable when its start acknowledgement was lost and it repeats start", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let now = 100;
    const jobs = helperJobs(db, { member: () => true, owns: () => true }, () => now);
    jobs.reserve(host, "slow", "Home");
    expect(jobs.take(host, "slow", "run")).toBe(true);
    expect(jobs.receipt("pixel", "pane", "run", "start")).toBe("work");
    for (let i = 0; i < 4; i++) {
      now += 30_000;
      expect(jobs.receipt("pixel", "pane", "run", "start")).toBe("work");
    }
    expect([...jobs.expire()]).toEqual([]);
    expect(jobs.read(guest)[0]).toMatchObject({ id: "slow", state: "working" });
  } finally {
    db.close();
  }
});

it("drops helper jobs from the room an hour after their last contact and keeps live ones", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let now = 1_000_000;
    const jobs = helperJobs(db, { member: () => true, owns: () => true }, () => now);
    const room = { roomId: "work", personId: "host" };
    const ids = (seat = room) => jobs.read(seat).map(job => job.id).sort();
    for (let i = 0; i < 150; i++) {
      jobs.reserve(host, "idle" + i, "Home");
      jobs.reserve(host, "never" + i, "Home");
      jobs.take(host, "never" + i, "never-run" + i);
      jobs.reserve(host, "lost" + i, "Home");
      jobs.take(host, "lost" + i, "lost-run" + i);
      jobs.receipt("pixel", "pane" + i, "lost-run" + i, "start");
    }
    jobs.reserve(host, "alive", "Home");
    jobs.take(host, "alive", "alive-run");
    jobs.receipt("pixel", "alive-pane", "alive-run", "start");
    jobs.reserve(host, "waiting", "Home", "alive");
    const step = (ms: number) => {
      for (const end = now + ms; now < end;) {
        now = Math.min(end, now + 30_000);
        expect(jobs.receipt("pixel", "alive-pane", "alive-run", "pulse")).toBe("work");
        jobs.expire();
      }
    };
    step(59 * 60_000);
    jobs.reserve(host, "fresh", "Home");
    jobs.take(host, "fresh", "fresh-run");
    expect(jobs.read(room)).toHaveLength(453);
    expect(jobs.read(room, "never0")[0]?.state).toBe("unreachable");
    expect(jobs.read(room, "lost0")[0]?.state).toBe("unreachable");
    expect(jobs.read(room, "idle0")[0]?.state).toBe("queued");
    step(60_000 + 1);
    expect(ids()).toEqual(["alive", "fresh", "waiting"]);
    expect(ids(host)).toEqual(["alive", "fresh", "waiting"]);
    expect(jobs.read(room, "alive")[0]?.state).toBe("working");
    expect(jobs.read(room, "fresh")[0]?.state).toBe("unreachable");
    // Late receipts from a dropped job neither revive it nor fail.
    expect(jobs.receipt("pixel", "pane0", "lost-run0", "pulse")).toBeUndefined();
    expect(jobs.receipt("pixel", "pane0", "lost-run0", "start")).toBeUndefined();
    expect(jobs.receipt("pixel", "pane0", "lost-run0", "exit", 0)).toBeUndefined();
    expect(jobs.receipt("pixel", "late-pane", "never-run0", "start")).toBeUndefined();
    expect(jobs.take(host, "idle0", "idle-run")).toBe(false);
    expect(jobs.read(room, "lost0")[0]?.state).toBe("cancelled");
    expect(ids()).toEqual(["alive", "fresh", "waiting"]);
    // A job queued behind a finished one gets its hour from the finish.
    expect(jobs.receipt("pixel", "alive-pane", "alive-run", "exit", 0)).toBe("work");
    now += 59 * 60_000;
    expect(ids()).toEqual(["alive", "waiting"]);
    now += 2 * 60_000;
    expect(ids()).toEqual(["alive"]);
    now += 30 * 24 * 3_600_000;
    expect(ids()).toEqual(["alive"]);
    expect(db.prepare("SELECT count(*) AS n FROM helper_jobs").get()).toEqual({ n: 1 });
  } finally {
    db.close();
  }
});

it("cancels only the stopped helper pane and keeps its cancelled row visible in recent reads", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let now = 1_000_000;
    const jobs = helperJobs(db, { member: () => true, owns: () => true }, () => now);
    jobs.reserve(host, "mine", "Home", undefined, "Mine");
    jobs.take(host, "mine", "run-mine");
    jobs.receipt("pixel", "pane-mine", "run-mine", "start");
    jobs.reserve(host, "theirs", "Home", undefined, "Theirs");
    jobs.take(host, "theirs", "run-theirs");
    jobs.receipt("pixel", "pane-theirs", "run-theirs", "start");
    expect(jobs.active()).toBe(2);

    expect(jobs.cancel("work", "pixel", "pane-mine")).toBe(true);
    expect(jobs.active()).toBe(1);
    const rows = jobs.read(guest);
    expect(rows.find((j) => j.id === "mine")?.state).toBe("cancelled");
    expect(rows.find((j) => j.id === "theirs")?.state).toBe("working");
  } finally {
    db.close();
  }
});
