import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";

import { createMemorySleep } from "./memory-sleep.ts";
import { markTidied, memorySyncDir, syncBotMemory } from "./memory-sync.ts";
import { restPlan } from "./note-rest-plan.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { restLife, type RestVersion } from "./testing/rest-lives.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());
const LIVES = Number(process.env.REST_LIVES ?? 10);

it(`loses nothing and says nothing old in ${LIVES} random lives on two PCs with a stop at any write`, async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const mine: RestVersion = { old: false, createMemorySleep, restPlan, syncBotMemory, memorySyncDir, markTidied };
  const dir = temps.make(join(tmpdir(), "rest-lives-"));
  const now = Date.now();
  const broken: Record<string, string[]> = {};
  let most = 0;
  for (let n = 0; n < LIVES; n++) {
    const life = await restLife(1_225_356 + 7_919 * n, dir, now, mine, mine);
    if (life.broken.length) broken[n] = life.broken;
    most = Math.max(most, life.most);
  }
  expect(broken).toEqual({});
  // the lives did rest choices
  expect(most).toBeGreaterThan(0.1);
}, 600_000);
