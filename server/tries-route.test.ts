import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ServerResponse } from "node:http";
import { beforeEach, expect, it, vi } from "vitest";

import { createBotRoutes } from "./bot-routes.ts";
import { removeTestData } from "./testing/test-home.ts";
import { botTries, triesPath, tryProject, VERIFY_TRIES_DIR } from "./tries.ts";

const BOT = "bot-tries-route";
const FOLDER = "C:/work/wink-app";
const at = (minute: number) => new Date(Date.UTC(2026, 11, 17, 5, minute)).toISOString();
const verify = (n: number, got: number) => ({
  ts: at(n), bot: BOT, chat: "t1", runId: `v${n}`, episode: "menu", try: n, expected: 0, got, fixed: got === 0 && n > 1, status: "completed", files: ["site/nav.css"],
  project: tryProject(FOLDER), kind: "live-verify", check: "tap target: 30px", result: got === 0 ? "HIT" : "MISS", model: "m", evidence: `verify v${n}`,
});
const command = { ts: at(9), bot: BOT, chat: "t1", runId: "c1", episode: "boot", try: 1, expected: "pass", got: "pass", fixed: true, status: "completed", files: ["src/boot.ts"], project: tryProject("D:/other"), kind: "test", check: "pnpm test boot", result: "HIT", model: "m", evidence: "pnpm test boot -> exit 0" };

function routes(task?: { cwd?: string | null }) {
  const store = { bot: (id: string) => (id === BOT ? { id: BOT, cwd: FOLDER } : undefined), taskByThread: vi.fn(() => task) };
  return { store, routes: createBotRoutes({ store } as unknown as Parameters<typeof createBotRoutes>[0]) };
}

async function get(chat: string | null, task?: { cwd?: string | null }, bot = BOT) {
  const { routes: made } = routes(task);
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await made.tries(res as unknown as ServerResponse, [`/api/bots/${bot}/tries`, bot] as RegExpMatchArray, chat);
  return { status: res.writeHead.mock.calls[0]?.[0] as number, body: JSON.parse(String(res.end.mock.calls[0]?.[0])) };
}

beforeEach(() => removeTestData(VERIFY_TRIES_DIR));

it("reads a bot's tries grouped by problem, newest first, with the chat's project, and writes nothing", async () => {
  const path = triesPath(BOT);
  mkdirSync(dirname(path), { recursive: true });
  const text = [verify(1, 2), verify(2, 1), verify(3, 0), command].map((row) => `${JSON.stringify(row)}\n`).join("");
  writeFileSync(path, text);
  const before = statSync(path).mtimeMs;

  const { status, body } = await get("t1");

  expect(status).toBe(200);
  expect(body.project).toBe(tryProject(FOLDER));
  expect(body.problems).toEqual(JSON.parse(JSON.stringify(await botTries(BOT))));
  expect(body.problems.map((problem: { kind: string; tries: unknown[] }) => [problem.kind, problem.tries.length])).toEqual([["test", 1], ["live-verify", 3]]);
  expect(body.problems[1].tries.map((each: { try: number; result: string }) => `${each.try} ${each.result}`)).toEqual(["3 HIT", "2 MISS", "1 MISS"]);
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(statSync(path).mtimeMs).toBe(before);
});

it("names the project by the chat's own folder, then the bot's, the way tries are saved", async () => {
  expect((await get("t2", { cwd: "D:/other" })).body.project).toBe(tryProject("D:/other"));
  expect((await get("t2", { cwd: null })).body.project).toBe("");
  expect((await get(null)).body.project).toBe(tryProject(FOLDER));
});

it("answers an empty list for a bot with no tries, and 404 for no such bot", async () => {
  expect(await get("t1")).toEqual({ status: 200, body: { project: tryProject(FOLDER), problems: [] } });
  expect((await get("t1", undefined, "bot-missing")).status).toBe(404);
});
