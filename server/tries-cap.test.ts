import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { removeTestData } from "./testing/test-home.ts";
import { botTries, createTries, saveTry, setTryChats, setTryContext, triesPath, VERIFY_TRIES_DIR, type TryEnd } from "./tries.ts";
import { readTries, triesSummary } from "./tries-read.ts";

const lines = (bot: string) => existsSync(triesPath(bot)) ? readFileSync(triesPath(bot), "utf8").trim().split("\n") : [];
const test = (i: number, result: "HIT" | "MISS", bot = "bot-1") => ({
  ts: new Date(1_700_000_000_000 + i * 1000).toISOString(), bot, chat: "thread-1", runId: `r${i}`, episode: `p${i}`, try: 1, expected: "pass" as const, got: result === "HIT" ? "pass" as const : "fail" as const,
  fixed: result === "HIT", status: "completed" as const, files: [], project: "", kind: "test" as const, check: `cmd ${i}`, result, model: "m", evidence: `cmd ${i} -> exit ${result === "HIT" ? 0 : 1}`,
});
const end = (runId: string, extra: Partial<TryEnd> = {}): TryEnd => ({ bot: "bot-1", chat: "thread-1", runId, episode: "episode-1", status: "completed", problems: 0, files: ["site/index.html"], ...extra });
const kept = async () => (await botTries("bot-1")).flatMap(problem => problem.tries).map(row => Number(row.runId.slice(1))).sort((a, b) => a - b);
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

beforeEach(() => removeTestData(VERIFY_TRIES_DIR));
afterEach(() => {
  setTryContext(undefined);
  setTryChats(undefined);
});

const SUMMARY = fileURLToPath(new URL("../scripts/tries-summary.ts", import.meta.url));
const summary = () => {
  const run = spawnSync(process.execPath, [SUMMARY, DATA_DIR], { windowsHide: true, encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout) as Record<string, ReturnType<typeof triesSummary>>;
};

it("keeps 200 tries a bot, dropping whole solved problems, oldest first, and never a problem still open", async () => {
  for (let i = 0; i < 260; i++) await saveTry(test(i, i < 100 ? "HIT" : "MISS"));
  expect(lines("bot-1").length).toBeLessThanOrEqual(251);
  expect(await kept()).toEqual(range(60, 260));
  removeTestData(VERIFY_TRIES_DIR);
  for (let i = 0; i < 260; i++) await saveTry(test(i, "MISS"));
  expect(await kept()).toEqual(range(0, 260));
});

it("drops a solved problem's tries together, never its HIT alone", async () => {
  for (let i = 0; i < 130; i++) {
    await saveTry({ ...test(2 * i, "MISS"), episode: `p${i}`, try: 1 });
    await saveTry({ ...test(2 * i + 1, "HIT"), episode: `p${i}`, try: 2 });
  }
  const problems = await botTries("bot-1");
  expect(problems.every(problem => problem.tries.map(row => row.result).join() === "HIT,MISS")).toBe(true);
});

it("keeps the first-try rate right however many problems are cut, from a small file", async () => {
  // 6 in 10 problems are fixed by their first try, the rest by their second.
  for (let i = 0, at = 0; i < 1000; i++) {
    if (i % 10 >= 6) await saveTry({ ...test(at++, "MISS"), episode: `p${i}`, try: 1 });
    await saveTry({ ...test(at++, "HIT"), episode: `p${i}`, try: i % 10 >= 6 ? 2 : 1 });
  }
  expect(lines("bot-1").length).toBeLessThanOrEqual(251);
  expect(summary()["bot-1"]).toEqual({
    tries: 1400, hit: 1000, miss: 400, noReading: 0, problems: 1000,
    firstTry: { fixes: 1000, worked: 600, rate: 0.6 }, repeatedMisses: [],
  });
});

it("reads two pages checked in one turn as two problems", async () => {
  const record = createTries();
  await record(end("run-1", { problems: 2, files: ["site/index.html"] }));
  await record(end("run-2", { problems: 0, files: ["site/about.html"] }));
  expect((await botTries("bot-1")).map(problem => [problem.check, problem.result])).toEqual([["site/about.html", "HIT"], ["site/index.html", "MISS"]]);
  expect(triesSummary(await readTries(triesPath("bot-1"))).firstTry).toEqual({ fixes: 0, worked: 0, rate: null });
});

it("hides a deleted chat's tries and drops them from the file at the next cut", async () => {
  await saveTry({ ...test(0, "MISS"), chat: "thread-gone", check: "private check" });
  setTryChats(chat => chat !== "thread-gone");
  expect((await botTries("bot-1")).map(problem => problem.chat)).toEqual([]);
  for (let i = 1; i < 260; i++) await saveTry(test(i, "MISS"));
  expect(lines("bot-1").join("\n")).not.toContain("thread-gone");
  expect(lines("bot-1").join("\n")).not.toContain("private check");
  expect((await botTries("bot-1")).some(problem => problem.chat === "thread-gone")).toBe(false);
});

it("saves every row whole when two bots and two sources write at once", async () => {
  const verify = createTries();
  await Promise.all([
    ...range(0, 20).map(i => verify(end(`v${i}`))),
    ...range(0, 20).map(i => saveTry(test(i, "MISS"))),
    ...range(0, 40).map(i => saveTry(test(i, "HIT", "bot-2"))),
  ]);
  expect(lines("bot-1").map(line => JSON.parse(line).runId).sort()).toEqual([...range(0, 20).map(i => `r${i}`), ...range(0, 20).map(i => `v${i}`)].sort());
  expect(lines("bot-2").map(line => JSON.parse(line).runId)).toHaveLength(40);
});

it("gives Live Verify rows the project, model, check, result and evidence once the server names them", async () => {
  setTryContext((bot, chat) => bot === "bot-1" && chat === "thread-1" ? { project: "c:\\work\\site", model: "claude-test" } : undefined);
  const record = createTries();
  await record(end("run-1", { problems: 2, issue: "contrast 3.1:1, needs 4.5:1" }));
  await record(end("run-2"));
  await record(end("run-3", { status: "blocked", errorCode: "timeout" }));
  expect(lines("bot-1").map(line => JSON.parse(line)).map(row => [row.kind, row.check, row.result, row.project, row.model, row.evidence])).toEqual([
    ["live-verify", "contrast 3.1:1, needs 4.5:1", "MISS", "c:\\work\\site", "claude-test", "verify run-1"],
    ["live-verify", "site/index.html", "HIT", "c:\\work\\site", "claude-test", "verify run-2"],
    ["live-verify", "site/index.html", "NO-READING", "c:\\work\\site", "claude-test", "verify run-3"],
  ]);
});

it("returns a bot's tries grouped by problem, newest first, reading older Live Verify rows too", async () => {
  const record = createTries();
  await record(end("run-1", { problems: 2 }));
  await record(end("run-2"));
  await saveTry({ ...test(1, "MISS"), ts: new Date(Date.now() + 60_000).toISOString(), episode: "cmd", try: 1 });
  await saveTry({ ...test(2, "HIT"), ts: new Date(Date.now() + 120_000).toISOString(), episode: "cmd", try: 2 });
  const problems = await botTries("bot-1");
  expect(problems.map(problem => [problem.kind, problem.check, problem.result, problem.tries.map(row => [row.try, row.result])])).toEqual([
    ["test", "cmd 1", "HIT", [[2, "HIT"], [1, "MISS"]]],
    ["live-verify", "site/index.html", "HIT", [[2, "HIT"], [1, "MISS"]]],
  ]);
  expect(await botTries("bot-none")).toEqual([]);
});
