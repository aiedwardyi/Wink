import { afterEach, expect, it, vi } from "vitest";
import { createMapRuns, timeLeft, usualTimes, type RunCheck } from "./map-runs.ts";

const MIN = 60_000;
const start = Date.parse("2026-12-20T10:00:00Z");
const time = (minutes: number) => new Date(start + minutes * MIN).toISOString();
const done = (name: string, from: number, to: number, conclusion = "SUCCESS"): RunCheck => ({ name, status: "COMPLETED", conclusion, startedAt: time(from), completedAt: time(to) });
const runs = (name: string, from: number): RunCheck => ({ name, status: "IN_PROGRESS", conclusion: null, startedAt: time(from), completedAt: null });
const waits = (name: string): RunCheck => ({ name, status: "QUEUED", conclusion: null, startedAt: null, completedAt: null });
/** A green run: test takes so many minutes, then a small check that waits for it. */
const green = (test: number) => ({ total: 4, checks: [done("lint", 0, 1), done("test", 0, test), done("all green", test + 0.05, test + 0.55), done("docs", 0, 0, "SKIPPED")] });
const known = usualTimes([green(8), green(9), green(30), green(7), green(8), green(60)]);
const say = (checks: RunCheck[], minutes: number, end?: number) => timeLeft(checks, known, start + minutes * MIN, end);

it("takes the second slowest of the last five green runs as the usual time", () => {
  expect(known?.usual.get("test")).toBe(9);
  expect(known?.usual.get("lint")).toBe(1);
  expect([...known!.last]).toEqual(["all green"]);
  expect(known?.total).toBe(4);
  expect(usualTimes([])).toBeNull();
  expect(usualTimes([{ total: 1, checks: [done("docs", 0, 0, "SKIPPED")] }])).toBeNull();
});

it("counts down with the slowest check and fills the ring", () => {
  const first = say([runs("lint", 0), runs("test", 0)], 1);
  expect(first.run.left).toBe(9);
  expect(first.run.part).toBeCloseTo(1 / 9.55, 1);
  const half = say([done("lint", 0, 1), runs("test", 0)], 5, first.end);
  expect(half.run.left).toBe(5);
  expect(half.run.part!).toBeGreaterThan(first.run.part!);
  expect(say([done("lint", 0, 1), waits("test")], 1).run.left).toBe(10);
  expect(say([done("lint", 0, 1), done("test", 0, 9), runs("all green", 9)], 9.1).run.left).toBe(1);
});

it("never moves the end later: over a minute behind it says so", () => {
  const { end } = say([runs("test", 0)], 1);
  expect(say([runs("test", 0.5)], 2, end)).toMatchObject({ run: { left: 8 }, end });
  expect(say([runs("test", 5)], 6, end)).toEqual({ run: { late: true }, end });
  expect(say([runs("test", 0)], 12, end)).toEqual({ run: { late: true }, end });
});

it("says how long the checks run when no green run tells how long they take", () => {
  expect(timeLeft([runs("test", 0)], null, start + 5 * MIN)).toEqual({ run: { since: 5 }, end: Infinity });
  expect(timeLeft([waits("test")], null, start)).toEqual({ run: { since: 1 }, end: Infinity });
  expect(say([done("lint", 0, 1), runs("brand new", 1)], 3)).toEqual({ run: { since: 3 }, end: Infinity });
});

afterEach(() => { vi.useRealTimers(); });
/** One pull request on one commit: the ring at each minute, from the checks GitHub lists then. */
async function ring(...steps: [minutes: number, checks: RunCheck[]][]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  const read = createMapRuns();
  const commits = (checks: RunCheck[], more = {}) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { ...more, contexts: { totalCount: checks.length, nodes: checks } } } }] } });
  const said: unknown[] = [];
  for (const [minutes, checks] of steps) {
    vi.setSystemTime(start + minutes * MIN);
    const found = await read("p", [], [{ id: "PR_1", number: 1, sha: "abc", running: true }], async (answer, _query, vars) => answer.parse({ data: vars.length
      ? { nodes: [{ number: 1, ...commits(checks) }] }
      : { repository: { pullRequests: { nodes: [commits([done("test", -60, -52), done("publish", -60, -45)], { state: "SUCCESS" })] } } } }));
    const run = found.get(1)?.run;
    said.push(run?.late ? "late" : run?.left ?? { since: run?.since });
  }
  return said;
}

it("stays longer than usual on a commit, whatever finishes or starts", async () => {
  expect(await ring(
    [2, [runs("test", 0)]],
    [2.5, [runs("test", 0), runs("publish", 2.5)]],
    [3, [runs("test", 0), done("publish", 2.5, 3)]],
    [4, [done("test", 0, 4), done("publish", 2.5, 3), runs("brand new", 4)]],
  )).toEqual([6, "late", "late", "late"]);
});

it("counts the minutes anew when a check of the commit runs again", async () => {
  expect(await ring(
    [2, [runs("test", 0)]],
    [12, [runs("test", 0)]],
    [13, [runs("test", 13)]],
    [14, [runs("test", 13)]],
  )).toEqual([6, "late", 8, 7]);
  expect(await ring([2, [runs("test", 0)]], [12, [runs("test", 0)]], [13, [waits("test")]])).toEqual([6, "late", 8]);
});
