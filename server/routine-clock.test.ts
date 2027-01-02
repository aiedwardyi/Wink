import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { RoutineManager, type RoutineManagerOptions, type RoutineSchedule } from "./routines.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const dirs = createTempDirs();
const zone = process.env.TZ;
const hour = 3_600_000;
const weekdays = [0, 1, 2, 3, 4, 5, 6];
const daily: RoutineSchedule = { type: "daily", time: "09:00", weekdays };
const hourly: RoutineSchedule = { type: "interval", minutes: 60, weekdays };

afterEach(async () => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  await dirs.remove();
});

function pc(file: string, start: number, up = hour, bootId?: string) {
  let elapsed = 0;
  let skew = 0;
  const starts: number[] = [];
  const options: RoutineManagerOptions = {
    file,
    bootId,
    now: () => start + elapsed + skew,
    uptime: () => up + elapsed,
    botState: () => "ready",
    createTask: () => ({ threadId: String(starts.length) }),
    startTurn: async () => { starts.push(elapsed); },
    startChatTurn: async () => { starts.push(elapsed); },
    interruptTurn: async () => {},
  };
  let manager = new RoutineManager(options);
  return {
    starts,
    create: (schedule: RoutineSchedule) => manager.create({ name: "Check", prompt: "Look", botId: "b", runOn: "cloud", schedule }),
    wake: (at: number) => manager.create({ name: "Wake", prompt: "Look", botId: "b", runOn: "cloud", schedule: { type: "once", at } }, undefined, { threadId: "chat" }),
    restart(at: number, jump: number) {
      elapsed = at;
      skew = jump;
      manager = new RoutineManager(options);
    },
    async tick(at: number, jump = 0, restart = false, boot?: number) {
      elapsed = at;
      skew = jump;
      if (boot !== undefined) {
        up = -boot;
        if (options.bootId) options.bootId = "second";
      }
      if (restart) manager = new RoutineManager(options);
      await manager.tick();
      for (const run of manager.listRuns()) if (run.status === "running") manager.failThread(run.threadId!, "finished");
    },
    runs: () => manager.listRuns(),
  };
}

it.each(Array.from({ length: 20 }, (_, i) => i * 10))("rings once on 10 dates from day %i with a jumping clock and restarts on either PC", async (first) => {
  process.env.TZ = "America/New_York";
  const dir = dirs.make(join(tmpdir(), "routine-clock-"));
  const jumps = [5_000, -5_000, 9 * hour, -9 * hour, 192 * hour, -192 * hour];
  const counts = { early: 0, twice: 0, never: 0, missed: 0 };
  const offset = first % 50;
  let seed = 358 + first - offset;
  const restart = () => (seed = seed * 16807 % 2147483647) % 3 === 0;
  for (let i = 0; i < offset * 6; i++) restart();
  for (let day = first; day < first + 10; day++) {
    const start = new Date(2026, 4, 1 + day, 8).getTime();
    for (const [n, schedule] of [daily, hourly].entries()) {
      const host = pc(join(dir, `${day}-${n}.json`), start);
      host.create(schedule);
      const jump = jumps[(day + n) % jumps.length]!;
      await host.tick(hour - 1_000, jump, restart());
      await host.tick(hour, 0, restart());
      await host.tick(hour, 0, restart());
      counts.early += host.starts.filter(at => at < hour).length;
      counts.twice += Math.max(0, host.starts.length - 1);
      counts.never += Number(!host.starts.includes(hour));
      counts.missed += host.runs().filter(run => run.status === "missed").length;
    }
  }
  expect(counts).toEqual({ early: 0, twice: 0, never: 0, missed: 0 });
});

it("keeps the next hour and the next morning after a correction and a restart", async () => {
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 2, 8).getTime());
  host.create(daily);
  host.create(hourly);
  await host.tick(hour, 192 * hour);
  await host.tick(hour, 0, true);
  await host.tick(hour * 2);
  await host.tick(hour * 25, 0, true);
  expect(host.starts).toEqual([hour, hour, hour * 2, hour * 25, hour * 25]);
  expect(host.runs().some(run => run.status === "missed")).toBe(false);
});

it.each([-1, 1])("keeps nine local when the PC started %i hour behind", async (hours) => {
  const start = new Date(2026, 5, 2, hours > 0 ? 7 : 8).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start);
  host.create(daily);
  await host.tick(hour / 2, hours * hour);
  await host.tick(hour, hours * hour);
  if (hours < 0) await host.tick(2 * hour, hours * hour);
  expect(host.starts).toEqual([hours > 0 ? hour : 2 * hour]);
});

it.each([-1, 1])("keeps a %i hour clock correction through restart before the next alarm", async hours => {
  const start = new Date(2026, 5, 2, hours > 0 ? 7 : 8).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start);
  host.create(daily);
  await host.tick(hour / 2, hours * hour);
  await host.tick(3 * hour / 4, hours * hour);
  await host.tick(hour, hours * hour, true);
  if (hours < 0) await host.tick(2 * hour, hours * hour);
  expect(host.starts).toEqual([hours > 0 ? hour : 2 * hour]);
});

it("recognizes a reboot even when the new uptime is longer", async () => {
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 2, 8).getTime(), hour / 4);
  host.create(daily);
  host.create(hourly);
  await host.tick(hour, 0, true, hour / 2);
  expect(host.starts).toEqual([hour, hour]);
});

it("catches up once when the PC booted after a one-time alarm with more uptime than before", async () => {
  const start = new Date(2026, 5, 1, 20).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start, 5 * 60_000);
  host.create({ type: "once", at: start + 13 * hour });
  const open = 13 * hour + 20 * 60_000;
  await host.tick(open, 0, true, 13 * hour + 10 * 60_000);
  await host.tick(open + 60_000, 0, true);
  expect(host.starts).toEqual([open]);
  expect(host.runs().map(run => run.scheduledFor)).toEqual([start + 13 * hour]);
});

it.each([false, true])("distinguishes a clock jump from a new boot with the same time and uptime (reboot %s)", async reboot => {
  const start = new Date(2026, 5, 1, 8).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start, 5 * 60_000, "first");
  host.create({ type: "once", at: start + hour });
  if (reboot) {
    await host.tick(2 * hour + 5 * 60_000, 0, true, 2 * hour - 5 * 60_000);
    expect(host.starts).toEqual([2 * hour + 5 * 60_000]);
  } else {
    await host.tick(5 * 60_000, 2 * hour, true);
    await host.tick(6 * 60_000);
    await host.tick(hour);
    expect(host.starts).toEqual([hour]);
  }
});

it.each(["daily", "wake"])("keeps a late %s after an overnight boot with an older save", async kind => {
  const start = new Date(2026, 5, 1, 20).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start, 5 * 60_000);
  if (kind === "wake") host.wake(start + 13 * hour);
  else host.create(daily);
  const open = (kind === "wake" ? 25 : 13) * hour + 20 * 60_000;
  await host.tick(open, 0, true, open - 10 * 60_000);
  expect(host.starts).toEqual([open]);
});

it("keeps a same-day jump from starting a one-time alarm on an older save", async () => {
  const start = new Date(2026, 5, 1, 8).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start, 5 * 60_000);
  host.create({ type: "once", at: start + hour });
  await host.tick(5 * 60_000, 2 * hour, true);
  await host.tick(6 * 60_000);
  await host.tick(hour);
  expect(host.starts).toEqual([hour]);
});

it("keeps the next morning after rebooting on a different day", async () => {
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 2, 8).getTime(), hour / 4);
  host.create(daily);
  host.create(hourly);
  await host.tick(25 * hour, 0, true, 24.5 * hour);
  expect(host.starts).toEqual([25 * hour, 25 * hour]);
});

it.each([1000, 5000])("keeps a one-time alarm after a temporary %i ms jump before it rings", async skew => {
  const start = new Date(2026, 5, 2, 8).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start);
  host.create({ type: "once", at: start + hour });
  await host.tick(hour - 3 * skew, skew);
  await host.tick(hour - 2 * skew, skew);
  await host.tick(hour - skew);
  await host.tick(hour);
  expect(host.starts).toEqual([hour]);
});

it("rings in the due minute on the first sweep in another country", async () => {
  process.env.TZ = "Asia/Seoul";
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), Date.parse("2026-06-02T08:00:00+09:00"));
  host.create(daily);
  process.env.TZ = "Europe/London";
  await host.tick(9 * hour + 150, 0, true);
  expect(host.starts).toEqual([9 * hour + 150]);
});

it("catches up at ten in Hong Kong and rings at nine tomorrow after leaving Seoul", async () => {
  process.env.TZ = "Asia/Seoul";
  const start = new Date(2026, 5, 1, 20).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start, 5 * 60_000);
  host.create(daily);
  process.env.TZ = "Asia/Hong_Kong";
  await host.tick(15 * hour, 0, true);
  await host.tick(15 * hour, 0, true);
  await host.tick(38 * hour);
  expect(host.starts).toEqual([15 * hour, 38 * hour]);
  expect(host.runs().map(run => run.scheduledFor).sort()).toEqual([start + 14 * hour, start + 38 * hour]);
});

it.each([
  ["Asia/Hong_Kong", "Asia/Seoul", "09:00", 12.5 * hour, 12 * hour],
  ["Asia/Seoul", "Asia/Hong_Kong", "23:00", 5 * hour + 10 * 60_000, 4 * hour],
] as const)("keeps the pending local date going from %s to %s", async (from, to, time, open, due) => {
  process.env.TZ = from;
  const start = new Date(2026, 5, 1, 20).getTime();
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), start);
  host.create({ type: "daily", time, weekdays });
  process.env.TZ = to;
  await host.tick(open, 0, true);
  expect(host.starts).toEqual([open]);
  expect(host.runs()[0]?.scheduledFor).toBe(start + due);
});

it("does not repeat the same nine after returning to the original zone", async () => {
  process.env.TZ = "Asia/Seoul";
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 1, 8).getTime());
  host.create(daily);
  await host.tick(hour);
  process.env.TZ = "Atlantic/Cape_Verde";
  await host.tick(hour + 5 * 60_000, 0, true);
  process.env.TZ = "Asia/Seoul";
  await host.tick(11 * hour + 5 * 60_000, 0, true);
  await host.tick(25 * hour);
  expect(host.starts).toEqual([hour, 25 * hour]);
});

it("keeps the next local morning after flying east across midnight", async () => {
  process.env.TZ = "Pacific/Honolulu";
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), Date.parse("2026-06-02T08:00:00-10:00"));
  host.create(daily);
  await host.tick(hour);
  process.env.TZ = "Asia/Seoul";
  await host.tick(5 * hour, 0, true);
  await host.tick(6 * hour);
  expect(host.starts).toEqual([hour, 6 * hour]);
});

it("keeps nine local after changing countries, including a restart", async () => {
  process.env.TZ = "Asia/Seoul";
  const file = join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json");
  const host = pc(file, Date.parse("2026-06-02T08:00:00+09:00"));
  host.create(daily);
  process.env.TZ = "Europe/London";
  await host.tick(hour, 0, true);
  expect(host.starts).toEqual([]);
  await host.tick(9 * hour);
  expect(host.starts).toEqual([9 * hour]);
});

it("reads a version one schedule and keeps its original time and fields", async () => {
  const file = join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json");
  const start = new Date(2026, 5, 2, 8).getTime();
  const host = pc(file, start);
  host.create(daily);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ version: 1, routines: saved.routines, runs: [] }));
  await host.tick(hour, 0, true);
  expect(host.starts).toEqual([hour]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 1, routines: [{ schedule: daily, nextRunAt: start + 25 * hour }] });
});

it.each(["open", "restart", "reboot", "old file"])("keeps today's alarms when tomorrow's clock saved their first run (%s)", async mode => {
  const file = join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json");
  const host = pc(file, new Date(2026, 5, 3, 8).getTime());
  host.create(daily);
  host.create(hourly);
  if (mode === "old file") {
    const disk = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ version: 1, routines: disk.routines, runs: [] }));
  }
  await host.tick(60_000, -24 * hour, mode !== "open", mode === "reboot" ? 0 : undefined);
  await host.tick(70_000, -24 * hour);
  await host.tick(hour, -24 * hour);
  await host.tick(hour, -24 * hour, true);
  expect(host.starts).toEqual([hour, hour]);
  expect(host.runs().map(run => run.scheduledFor)).toEqual(Array(2).fill(new Date(2026, 5, 2, 9).getTime()));
});

it.each([0, 1_000])("uses the corrected clock when the first check comes %i ms after startup", async delay => {
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 2, 8).getTime());
  host.create(daily);
  host.restart(hour - delay, -hour / 2);
  await host.tick(hour, -hour / 2);
  await host.tick(1.5 * hour, -hour / 2);
  expect(host.starts).toEqual([1.5 * hour]);
});

it("catches up after sleep across the first corrected alarm", async () => {
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 2, 10).getTime());
  host.create(daily);
  host.create(hourly);
  const jump = -hour - 10_000;
  await host.tick(0, jump, true);
  await host.tick(70_000, jump);
  await host.tick(70_000, jump, true);
  expect(host.starts).toEqual([70_000, 70_000]);
  expect(host.runs().map(run => run.scheduledFor)).toEqual(Array(2).fill(new Date(2026, 5, 2, 9).getTime()));
});

it("rings in the first minute back on today's schedule, once across two restarts", async () => {
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), new Date(2026, 5, 2, 10).getTime());
  host.create(daily);
  host.create(hourly);
  await host.tick(5_000, -hour, true);
  await host.tick(10_000, -hour, true);
  await host.tick(hour, -hour);
  expect(host.starts).toEqual([5_000, 5_000, hour]);
});

it("repairs a previous version's future run after the PC clock returns", async () => {
  const file = join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json");
  const start = new Date(2026, 5, 2, 8).getTime();
  const host = pc(file, start);
  host.create(daily);
  host.create(hourly);
  await host.tick(193 * hour);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ version: 1, routines: disk.routines, runs: disk.runs }));
  const corrected = pc(file, start);
  await corrected.tick(hour);
  expect(corrected.starts).toEqual([hour, hour]);
});

it("rings once through both copies of fall back and on the next morning", async () => {
  process.env.TZ = "America/New_York";
  const host = pc(join(dirs.make(join(tmpdir(), "routine-clock-")), "alarms.json"), Date.parse("2026-11-01T00:30:00-04:00"));
  host.create({ type: "daily", time: "01:30", weekdays });
  await host.tick(hour);
  await host.tick(hour * 2, 0, true);
  await host.tick(hour * 26);
  expect(host.starts).toEqual([hour, hour * 26]);
});
