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

function pc(file: string, start: number, up = hour) {
  let elapsed = 0;
  let skew = 0;
  const starts: number[] = [];
  const options: RoutineManagerOptions = {
    file,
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
    async tick(at: number, jump = 0, restart = false, boot?: number) {
      elapsed = at;
      skew = jump;
      if (boot !== undefined) up = -boot;
      if (restart) manager = new RoutineManager(options);
      await manager.tick();
      for (const run of manager.listRuns()) if (run.status === "running") manager.failThread(run.threadId!, "finished");
    },
    runs: () => manager.listRuns(),
  };
}

it("rings once on 200 dates with a jumping clock and restarts on either PC", async () => {
  process.env.TZ = "America/New_York";
  const dir = dirs.make(join(tmpdir(), "routine-clock-"));
  const jumps = [5_000, -5_000, 9 * hour, -9 * hour, 192 * hour, -192 * hour];
  const counts = { early: 0, twice: 0, never: 0, missed: 0 };
  let seed = 358;
  const restart = () => (seed = seed * 16807 % 2147483647) % 3 === 0;
  for (let day = 0; day < 200; day++) {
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
