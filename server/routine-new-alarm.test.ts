import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const dirs = createTempDirs();
afterEach(() => dirs.remove());
const second = 1_000, hour = 3_600_000;
const weekdays = [0, 1, 2, 3, 4, 5, 6];

async function ringsAfterMaking(clock: { wall: (t: number) => number; uptime: (t: number) => number }) {
  let t = 900;
  const rings: number[] = [];
  const manager = new RoutineManager({
    file: join(dirs.make(join(tmpdir(), "omb-new-alarm-")), "alarms.json"),
    now: () => clock.wall(t), uptime: () => clock.uptime(t),
    botState: () => "ready", createTask: () => ({ threadId: String(rings.length) }),
    startTurn: async () => { rings.push(t); }, startChatTurn: async () => {}, interruptTurn: async () => {},
  } as RoutineManagerOptions);
  t = 1_300;
  await manager.tick();
  t = 5_000;
  const made = manager.create({ name: "Hourly", prompt: "Look", botId: "b", runOn: "cloud", schedule: { type: "interval", minutes: 60, weekdays } });
  for (t = 11_300; t < 5_000 + hour; t += 10 * second) await manager.tick();
  return { rings, first: made.nextRunAt! - clock.wall(5_000) };
}
const start = new Date(2026, 5, 2, 9, 0, 0).getTime();

it("a new hourly alarm waits its hour on a Mac, whose uptime counts whole seconds", async () => {
  const { rings } = await ringsAfterMaking({ wall: t => start + t, uptime: t => Math.floor((start + t) / second) * second - (start - 5 * hour) });
  expect(rings).toEqual([]);
});

it("a new hourly alarm waits its hour while the PC sets its clock back two seconds", async () => {
  const { rings } = await ringsAfterMaking({ wall: t => start + t - (t > 1_000 ? 2 * second : 0), uptime: t => 5 * hour + t });
  expect(rings).toEqual([]);
});
