import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { helperJobs } from "./helper-jobs.ts";

const host = { roomId: "work", personId: "host", botId: "pixel" };
const guest = { roomId: "work", personId: "ben", botId: "mochi" };

it("moves only an unclaimed reservation to another PC and preserves the chain", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const jobs = helperJobs(db, { member: () => true, owns: () => true });
    jobs.reserve(host, "one", "Home");
    jobs.reserve(host, "two", "Home", "one");
    jobs.reserve(host, "three", "Home", "two");
    jobs.take(host, "one");
    jobs.started(host, "one");
    jobs.exited(host, "one", 0);
    expect(jobs.take(host, "two", "first")).toBe(true);
    expect(jobs.reserve(host, "two", "Office", "one")).toBe(false);
    expect(jobs.release(host, "two", "first")).toBe(true);
    expect(jobs.reserve(guest, "two", "Office", "one")).toBe(false);
    expect(jobs.reserve(host, "two", "Office")).toBe(false);
    expect(jobs.reserve(host, "two", "Office", "one")).toBe(true);
    expect(jobs.read(host, "two")[0]).toMatchObject({ pc: "Office", after: "one" });
    expect(jobs.take(host, "two", "second")).toBe(true);
    expect(jobs.receipt(host.botId, "pane", "second", "start")).toBe(host.roomId);
    expect(jobs.reserve(host, "two", "Home", "one")).toBe(false);
    jobs.receipt(host.botId, "pane", "second", "exit", 0);
    expect(jobs.reserve(host, "two", "Home", "one")).toBe(false);
    expect(jobs.take(host, "three")).toBe(true);
  } finally {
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
    for (let i = 0; i < 25; i++) {
      const id = "r" + i;
      jobs.reserve(host, id, "Home");
      jobs.take(host, id);
      jobs.started(host, id);
      jobs.exited(host, id, 0);
    }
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
    const replay = helperJobs(db, access);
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
